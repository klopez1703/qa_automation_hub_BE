const { createHash } = require('node:crypto');
const { normalizeQaFolder, readAzureDevOpsConfig } = require('../config/azureDevOps');
const { AzureDevOpsError, createAzureDevOpsClient } = require('./azureDevOps.service');
const mapInBatches = require('../utils/mapInBatches');
const { isAzureId, mapRunResult } = require('../utils/qaHubRun');

const AZURE_GIT_TYPES = new Set(['azurereposgit', 'tfsgit']);
const PARAMETER_TYPES = new Set(['select', 'text', 'boolean']);
const REQUEST_BATCH_SIZE = 5;
const BUILD_BATCH_SIZE = 50;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim().length > 0;
const isStringArray = (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string');
const isNonNegativeNumber = (value) => Number.isFinite(value) && value >= 0;

function invalidResponse(message) {
  return new AzureDevOpsError(message, { code: 'ADO_INVALID_RESPONSE' });
}

function getActiveQaSquad(actor) {
  const squad = actor?.squad;
  return isAzureId(squad?.id) && squad.active === true && isText(squad.name) ? squad : null;
}

async function getIfPresent(client, path, options) {
  try {
    return (await client.request(path, options)).data;
  } catch (error) {
    if (error instanceof AzureDevOpsError && error.upstreamStatus === 404) return null;
    throw error;
  }
}

class InvalidRepoJson extends AzureDevOpsError {
  constructor(filename, pipelineId) {
    super(filename + ' tiene un formato inválido en el pipeline ' + pipelineId + '.', {
      code: 'ADO_INVALID_RESPONSE',
    });
  }
}

async function readRepoJson(client, repositoryPath, branch, filename, pipelineId) {
  const item = await getIfPresent(client, repositoryPath + '/items', {
    organization: true,
    query: {
      path: '/' + filename,
      includeContent: true,
      '$format': 'json',
      'versionDescriptor.versionType': 'branch',
      'versionDescriptor.version': branch,
    },
  });
  if (item === null) return undefined;
  try {
    return JSON.parse(item.content.replace(/^\uFEFF/, ''));
  } catch {
    throw new InvalidRepoJson(filename, pipelineId);
  }
}

function invalidManifest(filename, pipelineId) {
  return invalidResponse(filename + ' tiene un formato inválido en el pipeline ' + pipelineId + '.');
}

function readMetadata(manifest, pipelineId) {
  const { displayName, description, category, stack, estimatedDurationMin, parameters } = manifest;
  if (
    (displayName !== undefined && !isText(displayName)) ||
    (description !== undefined && typeof description !== 'string') ||
    (category !== undefined && !isText(category)) ||
    (stack !== undefined && !isStringArray(stack)) ||
    (estimatedDurationMin !== undefined && !isNonNegativeNumber(estimatedDurationMin)) ||
    (parameters !== undefined && !Array.isArray(parameters))
  ) {
    throw invalidManifest('qa-portal.json', pipelineId);
  }

  const options = parameters?.map((parameter) => {
    if (!isRecord(parameter)) throw invalidManifest('qa-portal.json', pipelineId);
    const { name, label, type, defaultValue, required, options } = parameter;
    if (
      !isText(name) || !isText(label) || !PARAMETER_TYPES.has(type) || typeof defaultValue !== 'string' ||
      (options !== undefined && !isStringArray(options)) ||
      (required !== undefined && typeof required !== 'boolean')
    ) {
      throw invalidManifest('qa-portal.json', pipelineId);
    }
    return { name, label, type, defaultValue, required, options };
  });

  return { displayName, description, category, stack, estimatedDurationMin, parameters: options };
}

function readTestCases(inventory, pipelineId) {
  if (inventory === undefined) return [];
  const entries = Array.isArray(inventory) ? inventory : inventory?.testCases;
  if (!Array.isArray(entries)) throw invalidManifest('test-inventory.json', pipelineId);

  return entries.map((entry) => {
    if (!isRecord(entry)) throw invalidManifest('test-inventory.json', pipelineId);
    const { id, title, file, tags, avgDurationSec } = entry;
    if (!isText(id) || !isText(title) || !isText(file) || !isStringArray(tags) || !isNonNegativeNumber(avgDurationSec)) {
      throw invalidManifest('test-inventory.json', pipelineId);
    }
    return { id, title, file, tags, avgDurationSec };
  });
}

function excludePipeline(pipelineId, reason) {
  console.warn('Pipeline fuera del alcance de QA Hub por configuración.', { pipelineId, reason });
  return null;
}

async function loadRepositoryScope(client, repositoryId, pipelineId) {
  const path = '_apis/git/repositories/' + encodeURIComponent(repositoryId);
  const info = await getIfPresent(client, path, { organization: true });
  if (!info) return { reason: 'repositorio_no_encontrado' };
  if (!isText(info.id) || info.id.toLowerCase() !== repositoryId.toLowerCase() || !isText(info.name)) {
    throw invalidResponse('Azure DevOps devolvió un repositorio inválido para el pipeline ' + pipelineId + '.');
  }
  const ref = info.defaultBranch;
  if (typeof ref !== 'string' || !/^refs\/heads\/\S+$/.test(ref)) {
    return { reason: 'rama_predeterminada_no_identificada' };
  }
  const branch = ref.slice('refs/heads/'.length);
  let manifest;
  try {
    manifest = await readRepoJson(client, path, branch, 'qa-portal.json', pipelineId);
  } catch (error) {
    if (error instanceof InvalidRepoJson) return { reason: 'manifiesto_json_invalido' };
    throw error;
  }
  if (manifest === undefined) return { reason: 'manifiesto_ausente' };
  if (!isRecord(manifest)) return { reason: 'manifiesto_estructura_invalida' };
  if (!isText(manifest.squad)) return { reason: 'squad_ausente_o_invalido' };

  return { info, path, branch, manifest, squad: manifest.squad.trim() };
}

/** @returns {import('../types/qaHub').AutomationSuite} */
function makeSuite(pipeline, repository, inventory, lastRun) {
  const metadata = readMetadata(repository.manifest, pipeline.id);
  const testCases = readTestCases(inventory, pipeline.id);
  return {
    pipelineId: pipeline.id,
    pipelineName: pipeline.name,
    folder: normalizeQaFolder(pipeline.folder),
    repositoryId: repository.info.id,
    repositoryName: repository.info.name,
    squad: repository.squad,
    displayName: metadata.displayName ?? pipeline.name,
    description: metadata.description ?? '',
    category: metadata.category ?? 'Sin clasificar',
    stack: metadata.stack ?? [],
    estimatedDurationMin: metadata.estimatedDurationMin ?? Math.ceil(
      testCases.reduce((duration, item) => duration + item.avgDurationSec, 0) / 60
    ),
    lastRun,
    parameters: metadata.parameters ?? [],
    testCases,
  };
}

async function loadLatestRuns(client, pipelineIds) {
  /** @type {Map<number, NonNullable<import('../types/qaHub').AutomationSuite['lastRun']>>} */
  const latestRuns = new Map();
  for (let i = 0; i < pipelineIds.length; i += BUILD_BATCH_SIZE) {
    const batch = new Set(pipelineIds.slice(i, i + BUILD_BATCH_SIZE));
    const builds = await client.list('_apis/build/builds', {
      query: {
        definitions: [...batch].join(','),
        statusFilter: 'completed',
        maxBuildsPerDefinition: 1,
        queryOrder: 'finishTimeDescending',
      },
    });
    for (const build of builds) {
      const pipelineId = build.definition?.id;
      if (!batch.has(pipelineId)) continue;
      if (!Number.isSafeInteger(build.id) || !isText(build.finishTime) || !Number.isFinite(Date.parse(build.finishTime))) {
        throw invalidResponse('Azure DevOps devolvió una ejecución completada inválida.');
      }
      if (!latestRuns.has(pipelineId)) {
        latestRuns.set(pipelineId, {
          runId: build.id,
          state: 'completed',
          result: mapRunResult(build.result),
          finishedAt: build.finishTime,
        });
      }
    }
  }
  return latestRuns;
}

async function loadAgentsStatus(client) {
  const queues = await client.list('_apis/distributedtask/queues');
  // Azure asigna agentes hospedados por Microsoft por trabajo. Los registros de esos pools no representan capacidad.
  const poolIds = [...new Set(queues.filter((queue) => queue.pool?.isHosted === false).map((queue) => queue.pool.id))];
  const pools = await mapInBatches(poolIds, REQUEST_BATCH_SIZE, (id) => client.list('_apis/distributedtask/pools/' + id + '/agents', {
    organization: true,
    query: { includeAssignedRequest: true },
  }));

  const status = { total: 0, available: 0, busy: 0 };
  for (const agent of pools.flat()) {
    status.total += 1;
    if (agent.status !== 'online') continue;
    if (agent.assignedRequest) {
      status.busy += 1;
    } else if (agent.enabled) {
      status.available += 1;
    }
  }
  return status;
}

function createQaHubService(config = readAzureDevOpsConfig(), client = createAzureDevOpsClient(config)) {
  const catalogBySquad = new Map();
  const folder = normalizeQaFolder(config.qaFolder).toLowerCase();
  const isQaFolder = (candidate) => normalizeQaFolder(candidate).toLowerCase() === folder;

  async function getQaPipeline(pipelineId) {
    const detail = await getIfPresent(client, '_apis/pipelines/' + pipelineId);
    if (detail === null) return null;
    if (detail?.id !== pipelineId || typeof detail.folder !== 'string') {
      throw invalidResponse('Azure DevOps devolvió un detalle de pipeline inválido.');
    }
    return isQaFolder(detail.folder) ? detail : null;
  }

  async function listQaPipelines() {
    return (await client.list('_apis/pipelines', { query: { '$top': 100 } })).filter((pipeline) => {
      if (!Number.isSafeInteger(pipeline?.id) || !isText(pipeline.name) || typeof pipeline.folder !== 'string') {
        throw invalidResponse('Azure DevOps devolvió un pipeline inválido.');
      }
      return isQaFolder(pipeline.folder);
    });
  }

  async function resolveAuthorizedPipelines(actor, pipelineId) {
    const squad = getActiveQaSquad(actor);
    if (!squad) return [];
    const repos = new Map();
    const ids = pipelineId === undefined ? (await listQaPipelines()).map(({ id }) => id) : [pipelineId];
    const resolved = await mapInBatches(ids, REQUEST_BATCH_SIZE, async (id) => {
      const pipeline = await getQaPipeline(id);
      if (!pipeline) return null;

      const configured = pipeline.configuration?.repository;
      let definition;
      let repository = configured;
      if (!isText(configured?.id) || !isText(configured?.type)) {
        definition = await getIfPresent(client, '_apis/build/definitions/' + id);
        repository = definition?.repository;
        if (isText(configured?.id) && isText(repository?.id)
          && configured.id.toLowerCase() !== repository.id.toLowerCase()) {
          return excludePipeline(id, 'repositorio_no_coincide_con_el_pipeline');
        }
      }
      if (!isText(repository?.id) || !isText(repository.type) || !AZURE_GIT_TYPES.has(repository.type.toLowerCase())) {
        return excludePipeline(id, 'repositorio_azure_git_no_identificado');
      }

      const key = repository.id.toLowerCase();
      if (!repos.has(key)) repos.set(key, loadRepositoryScope(client, repository.id, id));
      const scope = await repos.get(key);
      if (scope.reason) return excludePipeline(id, scope.reason);
      return scope.squad === squad.name ? { pipeline, repository: scope, definition } : null;
    });
    return resolved.filter(Boolean);
  }

  async function getAuthorizedPipeline(pipelineId, actor) {
    const [entry] = await resolveAuthorizedPipelines(actor, pipelineId);
    return entry?.pipeline ?? null;
  }

  async function listAuthorizedPipelines(actor, pipelineId) {
    return (await resolveAuthorizedPipelines(actor, pipelineId)).map(({ pipeline }) => pipeline);
  }

  /** @returns {Promise<{ disabled: boolean, parameters: import('../types/qaHub').PipelineParameterOption[] } | null>} */
  async function getPipelineForRun(pipelineId, actor) {
    const [entry] = await resolveAuthorizedPipelines(actor, pipelineId);
    if (!entry) return null;
    const definition = entry.definition ?? await getIfPresent(client, '_apis/build/definitions/' + pipelineId);
    if (!definition) return null;
    if (definition.queueStatus === 'disabled') return { disabled: true, parameters: [] };
    return { disabled: false, parameters: readMetadata(entry.repository.manifest, pipelineId).parameters ?? [] };
  }

  /** @returns {Promise<import('../types/qaHub').CatalogResponse>} */
  async function loadCatalog(entries) {
    const inventories = new Map();
    const [suites, agentsStatus] = await Promise.all([
      loadLatestRuns(client, entries.map(({ pipeline }) => pipeline.id)).then((latestRuns) => (
        mapInBatches(entries, REQUEST_BATCH_SIZE, async ({ pipeline, repository }) => {
          const { path, branch } = repository;
          if (!inventories.has(path)) {
            inventories.set(path, readRepoJson(client, path, branch, 'test-inventory.json', pipeline.id));
          }
          return makeSuite(pipeline, repository, await inventories.get(path), latestRuns.get(pipeline.id));
        })
      )),
      loadAgentsStatus(client),
    ]);
    return { suites, agentsStatus, cachedAt: new Date().toISOString() };
  }

  /** @returns {Promise<import('../types/qaHub').CatalogResponse>} */
  async function getCatalog(actor, { refresh = false } = {}) {
    const squad = getActiveQaSquad(actor);
    const entries = await resolveAuthorizedPipelines(actor);
    if (!entries.length) {
      if (squad) catalogBySquad.delete(squad.id);
      return { suites: [], agentsStatus: { total: 0, available: 0, busy: 0 }, cachedAt: new Date().toISOString() };
    }

    // La autorización siempre precede a la lectura de caché o a la espera de una carga pendiente.
    const key = createHash('sha256').update(JSON.stringify([
      squad.name,
      entries.map(({ pipeline, repository }) => [
        pipeline.id, pipeline.name, pipeline.folder, repository.info.id, repository.info.name,
        repository.branch, repository.manifest,
      ]),
    ])).digest('hex');
    const now = Date.now();
    for (const [id, entry] of catalogBySquad) {
      if (!entry.pending && entry.expiresAt <= now) catalogBySquad.delete(id);
    }
    const prior = catalogBySquad.get(squad.id);
    if (prior?.key === key) {
      if (prior.pending) return prior.pending;
      if (!refresh) return prior.response;
    }

    const entry = { key, pending: null, response: null, expiresAt: 0 };
    catalogBySquad.set(squad.id, entry);
    entry.pending = loadCatalog(entries).then((response) => {
      entry.response = response;
      entry.expiresAt = Date.now() + config.catalogTtlMs;
      return response;
    }).finally(() => {
      entry.pending = null;
      if (!entry.response && catalogBySquad.get(squad.id) === entry) catalogBySquad.delete(squad.id);
    });
    return entry.pending;
  }

  return { getCatalog, getAuthorizedPipeline, getPipelineForRun, listAuthorizedPipelines };
}

module.exports = { createQaHubService, getActiveQaSquad };
