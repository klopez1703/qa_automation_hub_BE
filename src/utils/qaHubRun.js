const { AzureDevOpsError } = require('../services/azureDevOps.service');

/** @type {Map<string, import('../types/qaHub').PipelineRunState>} */
const RUN_STATES = new Map([
  ['inProgress', 'inProgress'],
  ['completed', 'completed'],
  ['canceling', 'canceling'],
  ['cancelling', 'canceling'],
]);

/** @type {Map<string, import('../types/qaHub').PipelineRunResult>} */
const RUN_RESULTS = new Map([
  ['succeeded', 'succeeded'],
  ['failed', 'failed'],
  ['canceled', 'canceled'],
  ['partiallySucceeded', 'partiallySucceeded'],
  ['succeededWithIssues', 'partiallySucceeded'],
]);

function isAzureId(value) {
  return Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
}

function mapRunState(state) {
  return RUN_STATES.get(state) ?? 'queued';
}

function mapRunResult(result) {
  return RUN_RESULTS.get(result) ?? 'none';
}

function readDate(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time) : undefined;
}

function readLegacyParameters(value) {
  if (typeof value !== 'string') return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

const textOrEmpty = (value) => typeof value === 'string' ? value : '';

/** @returns {import('../types/qaHub').RunStageProgress[]} */
function mapRunStages(records) {
  return records
    .filter((record) => typeof record?.type === 'string' && record.type.toLowerCase() === 'stage')
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((stage) => ({
      name: textOrEmpty(stage.name) || textOrEmpty(stage.identifier),
      state: mapRunState(stage.state),
      result: mapRunResult(stage.result),
    }))
    .filter((stage) => stage.name);
}

/** @returns {import('../types/qaHub').PipelineRun} */
function mapBuildRun(build, suiteName, auditedActor, stages) {
  const startedAt = readDate(build.startTime);
  const createdAt = readDate(build.queueTime) ?? startedAt;
  if (!createdAt) {
    throw new AzureDevOpsError('Azure DevOps devolvió una ejecución sin fecha de creación válida.', {
      code: 'ADO_INVALID_RESPONSE',
    });
  }

  const finishedAt = readDate(build.finishTime);
  const durationMs = startedAt && finishedAt ? finishedAt.getTime() - startedAt.getTime() : undefined;
  const legacy = readLegacyParameters(build.parameters);

  return {
    runId: build.id,
    pipelineId: build.definition.id,
    suiteName,
    branch: textOrEmpty(build.sourceBranch),
    environment: textOrEmpty(build.templateParameters?.environment ?? legacy?.environment),
    suiteTag: textOrEmpty(build.templateParameters?.suiteTag ?? legacy?.suiteTag),
    triggeredBy: auditedActor || textOrEmpty(build.requestedBy?.displayName) || textOrEmpty(build.requestedFor?.displayName),
    state: mapRunState(build.status),
    result: mapRunResult(build.result),
    createdAt: createdAt.toISOString(),
    finishedAt: finishedAt?.toISOString(),
    durationSec: durationMs !== undefined && durationMs >= 0 ? Math.floor(durationMs / 1000) : undefined,
    stages,
  };
}

module.exports = { isAzureId, mapBuildRun, mapRunResult, mapRunStages, mapRunState };
