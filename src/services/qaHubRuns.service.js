const { AzureDevOpsError } = require('./azureDevOps.service');
const { getActiveQaSquad } = require('./qaHub.service');
const { createQaHubLogsService } = require('./qaHubLogs.service');
const { loadRunResults } = require('./qaHubResults.service');
const mapInBatches = require('../utils/mapInBatches');
const { isAzureId, mapBuildRun, mapRunResult, mapRunStages, mapRunState } = require('../utils/qaHubRun');

const DEFAULT_RUN_LIMIT = 20;
const MAX_RUN_LIMIT = 100;
const BUILD_BATCH_SIZE = 50;
const TIMELINE_BATCH_SIZE = 5;
// Azure BuildStatus flags: InProgress, Cancelling, Postponed, NotStarted.
const ACTIVE_BUILD_STATUSES = 1 | 4 | 8 | 32;
const CANCELABLE_BUILD_STATES = new Set(['notStarted', 'postponed', 'queued', 'inProgress']);
const CANCEL_RECHECK_STATUSES = new Set([400, 404, 408, 409, 412, 500]);
const CANCEL_RECHECK_CODES = new Set(['ADO_TIMEOUT', 'ADO_CONNECTION_ERROR', 'ADO_INVALID_RESPONSE']);

class QaHubRunError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readAzureId(value, name) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !isAzureId(Number(value))) {
    throw new QaHubRunError(400, name + ' debe ser un entero positivo válido.');
  }
  return Number(value);
}

const readRunId = (value) => readAzureId(value, 'runId');
const readLogId = (value) => readAzureId(value, 'logId');

function readRunsQuery({ pipelineId, limit }) {
  if (pipelineId !== undefined && (typeof pipelineId !== 'string' || !/^\d+$/.test(pipelineId) || !isAzureId(Number(pipelineId)))) {
    throw new QaHubRunError(400, 'pipelineId debe ser un entero positivo válido.');
  }
  if (limit !== undefined && (typeof limit !== 'string' || !/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > MAX_RUN_LIMIT)) {
    throw new QaHubRunError(400, 'limit debe ser un entero entre 1 y ' + MAX_RUN_LIMIT + '.');
  }

  return {
    pipelineId: pipelineId === undefined ? undefined : Number(pipelineId),
    limit: limit === undefined ? DEFAULT_RUN_LIMIT : Number(limit),
  };
}

function normalizeBranch(branch) {
  const error = new QaHubRunError(400, 'branch debe ser una rama Git válida, con o sin el prefijo refs/heads/.');
  if (typeof branch !== 'string') throw error;

  const ref = branch.startsWith('refs/') ? branch : 'refs/heads/' + branch;
  const name = ref.slice('refs/heads/'.length);
  const invalidCharacters = /[\u0000-\u0020\u007f~^:?*\[\\]/;
  if (
    !ref.startsWith('refs/heads/') || name === '@' || name.startsWith('-') ||
    invalidCharacters.test(name) || name.includes('..') || name.includes('@{') || name.endsWith('.') ||
    name.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))
  ) {
    throw error;
  }

  return ref;
}

/** @returns {import('../types/qaHub').TriggerRunRequest} */
function readTriggerRequest(body) {
  const { pipelineId, branch, templateParameters } = body ?? {};
  if (!isAzureId(pipelineId)) throw new QaHubRunError(400, 'pipelineId debe ser un entero positivo válido.');
  if (
    templateParameters === null || typeof templateParameters !== 'object' || Array.isArray(templateParameters) ||
    Object.values(templateParameters).some((value) => typeof value !== 'string')
  ) {
    throw new QaHubRunError(400, 'templateParameters debe ser un objeto con valores de texto.');
  }

  return { pipelineId, branch: normalizeBranch(branch), templateParameters };
}

function toAzureParameters(parameters, definitions) {
  const byName = new Map(definitions.map((parameter) => [parameter.name, parameter]));
  for (const definition of definitions) {
    if (definition.required && !(Object.hasOwn(parameters, definition.name) && parameters[definition.name].trim())) {
      throw new QaHubRunError(400, 'Falta el parámetro obligatorio ' + definition.name + '.');
    }
  }

  return Object.fromEntries(Object.entries(parameters).map(([name, value]) => {
    const parameter = byName.get(name);
    if (!parameter) throw new QaHubRunError(400, 'El parámetro ' + name + ' no está declarado para este pipeline.');
    if (parameter.type === 'select' && !(parameter.options ?? [parameter.defaultValue]).includes(value)) {
      throw new QaHubRunError(400, 'El valor de ' + name + ' no coincide con las opciones del pipeline.');
    }
    if (parameter.type === 'boolean') {
      if (value !== 'true' && value !== 'false') {
        throw new QaHubRunError(400, 'El parámetro ' + name + ' debe ser "true" o "false".');
      }
      return [name, value === 'true'];
    }
    return [name, value];
  }));
}

function compareBuildDates(a, b) {
  const timeA = Date.parse(a.queueTime) || Date.parse(a.startTime) || 0;
  const timeB = Date.parse(b.queueTime) || Date.parse(b.startTime) || 0;
  return timeB - timeA || b.id - a.id;
}

function runNotFound() {
  return new QaHubRunError(404, 'Ejecución no encontrada en la carpeta de QA configurada.');
}

function isCancellationStarted(build) {
  return mapRunState(build.status) === 'canceling' || (build.status === 'completed' && build.result === 'canceled');
}

function ensureCancelable(build) {
  if (!CANCELABLE_BUILD_STATES.has(build.status)) {
    throw new QaHubRunError(409, 'Solo se pueden cancelar ejecuciones en cola o en progreso.');
  }
}

function createQaHubRunService({ config, client, getAuthorizedPipeline, getPipelineForRun, listAuthorizedPipelines, audit }) {
  const logs = createQaHubLogsService(client, config.pat);
  /** @type {Map<number, Promise<{ success: boolean }>>} */
  const pendingCancellations = new Map();

  async function listBuilds(pipelineIds, statusFilter, limit) {
    const builds = new Map();
    for (let i = 0; i < pipelineIds.length; i += BUILD_BATCH_SIZE) {
      const batch = new Set(pipelineIds.slice(i, i + BUILD_BATCH_SIZE));
      const result = await client.list('_apis/build/builds', {
        maxItems: limit,
        query: {
          definitions: [...batch].join(','),
          statusFilter,
          queryOrder: 'queueTimeDescending',
          '$top': limit,
        },
      });
      for (const build of result) {
        if (batch.has(build?.definition?.id) && isAzureId(build.id)) builds.set(build.id, build);
      }
    }
    return [...builds.values()].sort(compareBuildDates).slice(0, limit);
  }

  async function readAuditActors(builds) {
    const actors = new Map();
    if (!audit || builds.length === 0) return actors;

    try {
      const entries = await audit.findMany({
        where: {
          organizationUrl: config.organizationUrl,
          project: config.project,
          runId: { in: builds.map((build) => build.id) },
        },
        select: { runId: true, pipelineId: true, triggeredBy: true },
      });
      for (const entry of entries) actors.set(entry.runId, entry);
    } catch (error) {
      // Las instalaciones previas a la migración pueden consultar el historial de Azure.
      const table = error.meta?.table;
      if (error.code !== 'P2021' || (table !== 'QaHubRunAudit' && table !== 'main.QaHubRunAudit')) throw error;
    }
    return actors;
  }

  /** @returns {Promise<import('../types/qaHub').RunStageProgress[]>} */
  async function loadRunStages(runId) {
    let timeline;
    try {
      ({ data: timeline } = await client.request('_apis/build/builds/' + runId + '/timeline'));
    } catch (error) {
      if (error instanceof AzureDevOpsError && error.upstreamStatus === 404) return [];
      throw error;
    }
    if (timeline === null) return [];
    if (!Array.isArray(timeline?.records)) {
      throw new AzureDevOpsError('Azure DevOps devolvió un registro de etapas inválido.', {
        code: 'ADO_INVALID_RESPONSE',
      });
    }
    return mapRunStages(timeline.records);
  }

  async function loadPipelineRun(build, suiteName, actors) {
    const actor = actors.get(build.id);
    const auditedActor = actor?.pipelineId === build.definition.id ? actor.triggeredBy : undefined;
    const stages = await loadRunStages(build.id);
    return mapBuildRun(build, suiteName, auditedActor, stages);
  }

  async function getBuild(runId) {
    let build;
    try {
      ({ data: build } = await client.request('_apis/build/builds/' + runId));
    } catch (error) {
      if (error instanceof AzureDevOpsError && error.upstreamStatus === 404) throw runNotFound();
      throw error;
    }
    if (build?.id !== runId || !isAzureId(build.definition?.id)) {
      throw new AzureDevOpsError('Azure DevOps devolvió una ejecución inválida.', { code: 'ADO_INVALID_RESPONSE' });
    }
    if (build.deleted === true) throw runNotFound();
    return build;
  }

  async function getScopedBuild(runId, actor) {
    if (!getActiveQaSquad(actor)) throw runNotFound();
    const build = await getBuild(runId);
    const pipeline = await getAuthorizedPipeline(build.definition.id, actor);
    if (!pipeline) throw runNotFound();
    return { build, pipeline };
  }

  async function getBuildForLogs(runId, actor, signal) {
    signal?.throwIfAborted();
    if (!isAzureId(runId)) throw new QaHubRunError(400, 'runId debe ser un entero positivo válido.');
    const scoped = await getScopedBuild(runId, actor);
    signal?.throwIfAborted();
    const result = mapRunResult(scoped.build.result);
    if (scoped.build.status !== 'completed' || (result !== 'failed' && result !== 'partiallySucceeded')) {
      throw new QaHubRunError(409, 'Los logs están disponibles para ejecuciones completadas con fallo o éxito parcial.');
    }
    return scoped;
  }

  /** @returns {Promise<import('../types/qaHub').RunLogsResponse>} */
  async function getRunLogs(runId, actor) {
    const { build } = await getBuildForLogs(runId, actor);
    return logs.summarize(build);
  }

  /** @returns {Promise<import('../types/qaHub').RunLogPreviewResponse>} */
  async function getRunLogPreview(runId, logId, actor) {
    if (!isAzureId(logId)) throw new QaHubRunError(400, 'logId debe ser un entero positivo válido.');
    const { build } = await getBuildForLogs(runId, actor);
    const preview = await logs.preview(build, logId);
    if (!preview) throw new QaHubRunError(404, 'El log solicitado no está disponible para esta ejecución.');
    return preview;
  }

  async function downloadRunLogs(runId, actor, signal) {
    const { build, pipeline } = await getBuildForLogs(runId, actor, signal);
    const download = await logs.download(build, pipeline.name || build.definition.name, signal);
    if (!download) throw new QaHubRunError(404, 'No hay contenido de logs disponible para esta ejecución.');
    return download;
  }

  /** @returns {Promise<import('../types/qaHub').RunDetailResponse>} */
  async function getRunResults(runId, actor, { includeArtifacts = false } = {}) {
    const { build, pipeline } = await getScopedBuild(runId, actor);
    const suiteName = [pipeline.name, build.definition.name].find((name) => typeof name === 'string' && name.trim());
    if (!suiteName) {
      throw new AzureDevOpsError('Azure DevOps devolvió un pipeline sin nombre válido.', {
        code: 'ADO_INVALID_RESPONSE',
      });
    }
    const [run, results] = await Promise.all([
      readAuditActors([build]).then((actors) => loadPipelineRun(build, suiteName, actors)),
      loadRunResults(client, build, includeArtifacts),
    ]);
    return { ...run, ...results };
  }

  async function cancelScopedRun(build) {
    const runId = build.id;
    if (isCancellationStarted(build)) return { success: true };
    ensureCancelable(build);

    let updateError;
    try {
      const { data: updated } = await client.request('_apis/build/builds/' + runId, {
        method: 'PATCH',
        body: { status: 'cancelling' },
      });
      if (updated?.id === runId && isCancellationStarted(updated)) return { success: true };
    } catch (error) {
      if (!(error instanceof AzureDevOpsError) || !(
        CANCEL_RECHECK_STATUSES.has(error.upstreamStatus) || CANCEL_RECHECK_CODES.has(error.code)
      )) {
        throw error;
      }
      updateError = error;
    }

    // La ejecución pudo terminar o empezar a cancelarse mientras Azure procesaba el PATCH.
    const current = await getBuild(runId);
    if (isCancellationStarted(current)) return { success: true };
    ensureCancelable(current);
    if (updateError) throw updateError;
    throw new AzureDevOpsError('Azure DevOps no confirmó la cancelación de la ejecución.', {
      code: 'ADO_INVALID_RESPONSE',
    });
  }

  async function cancelRun(runId, actor) {
    const { build } = await getScopedBuild(runId, actor);
    const pending = pendingCancellations.get(runId);
    if (pending) return pending;

    const cancellation = cancelScopedRun(build).finally(() => pendingCancellations.delete(runId));
    pendingCancellations.set(runId, cancellation);
    return cancellation;
  }

  /** @returns {Promise<import('../types/qaHub').PipelineRun[]>} */
  async function listRuns({ pipelineId, limit }, actor) {
    const pipelines = await listAuthorizedPipelines(actor, pipelineId);
    const pipelineNames = new Map(pipelines.map((pipeline) => [pipeline.id, pipeline.name]));
    if (pipelineNames.size === 0) return [];

    const pipelineIds = [...pipelineNames.keys()];
    const active = await listBuilds(pipelineIds, ACTIVE_BUILD_STATUSES, limit);
    const history = active.length < limit ? await listBuilds(pipelineIds, 'completed', limit) : [];
    // Si un build terminó entre las consultas, su versión completada prevalece.
    const byId = new Map([...active, ...history].map((build) => [build.id, build]));
    const builds = [...byId.values()].sort((a, b) => (
      Number(b.status !== 'completed') - Number(a.status !== 'completed') || compareBuildDates(a, b)
    )).slice(0, limit);

    const actors = await readAuditActors(builds);
    return mapInBatches(builds, TIMELINE_BATCH_SIZE, (build) => (
      loadPipelineRun(build, pipelineNames.get(build.definition.id), actors)
    ));
  }

  async function updateAudit(auditId, data) {
    try {
      await audit.update({ where: { id: auditId }, data });
    } catch (error) {
      console.error('Error al actualizar la auditoría de QA Hub.', {
        auditId,
        runId: data.runId,
        code: error.code ?? error.name,
      });
    }
  }

  /** @returns {Promise<import('../types/qaHub').TriggerRunResponse>} */
  async function triggerRun(request, actor) {
    const pipeline = await getPipelineForRun(request.pipelineId, actor);
    if (pipeline === null) throw new QaHubRunError(404, 'Pipeline no encontrado en la carpeta de QA configurada.');
    if (pipeline.disabled) throw new QaHubRunError(409, 'El procesamiento de ejecuciones está deshabilitado para este pipeline en Azure DevOps.');
    const templateParameters = toAzureParameters(request.templateParameters, pipeline.parameters);
    const attempt = await audit.create({
      data: {
        organizationUrl: config.organizationUrl,
        project: config.project,
        pipelineId: request.pipelineId,
        branch: request.branch,
        userId: actor.id,
        triggeredBy: actor.name || String(actor.id),
      },
      select: { id: true, requestedAt: true },
    });

    let run;
    try {
      ({ data: run } = await client.request('_apis/pipelines/' + request.pipelineId + '/runs', {
        method: 'POST',
        body: {
          resources: { repositories: { self: { refName: request.branch } } },
          templateParameters,
        },
      }));
      if (!isAzureId(run?.id)) {
        throw new AzureDevOpsError('Azure DevOps no devolvió un ID de ejecución válido.', { code: 'ADO_INVALID_RESPONSE' });
      }
    } catch (error) {
      const rejected = error instanceof AzureDevOpsError &&
        error.upstreamStatus >= 400 && error.upstreamStatus < 500 && error.upstreamStatus !== 408;
      await updateAudit(attempt.id, { status: rejected ? 'rejected' : 'unconfirmed' });

      if (rejected && (error.upstreamStatus === 400 || error.upstreamStatus === 422)) {
        throw new QaHubRunError(400, 'Azure DevOps rechazó el disparo. Revisa que la rama y los parámetros coincidan con el YAML.');
      }
      if (!rejected && error instanceof AzureDevOpsError) {
        throw new QaHubRunError(
          error.code === 'ADO_TIMEOUT' || error.upstreamStatus === 408 ? 504 : 502,
          'Azure DevOps no confirmó el disparo. Revisa las ejecuciones del pipeline antes de reintentar.'
        );
      }
      throw error;
    }

    const triggeredAt = Number.isFinite(Date.parse(run.createdDate)) ? new Date(run.createdDate) : attempt.requestedAt;
    await updateAudit(attempt.id, { status: 'triggered', runId: run.id, triggeredAt });

    const href = run._links?.web?.href;
    const webUrl = typeof href === 'string' && href.startsWith('https://') && URL.canParse(href)
      ? href
      : config.organizationUrl + '/' + encodeURIComponent(config.project) + '/_build/results?buildId=' + run.id;

    return {
      runId: run.id,
      pipelineId: request.pipelineId,
      state: mapRunState(run.state),
      webUrl,
      triggeredAt: triggeredAt.toISOString(),
    };
  }

  return { triggerRun, listRuns, getRunResults, cancelRun, getRunLogs, getRunLogPreview, downloadRunLogs };
}

module.exports = { QaHubRunError, readRunId, readLogId, readRunsQuery, readTriggerRequest, createQaHubRunService };
