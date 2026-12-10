const { normalizeQaFolder, readAzureDevOpsConfig } = require('../config/azureDevOps');
const { AzureDevOpsError, createAzureDevOpsClient } = require('./azureDevOps.service');
const mapInBatches = require('../utils/mapInBatches');
const { mapRunResult } = require('../utils/qaHubRun');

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

async function readRepoJson(client, repositoryPath, filename, pipelineId) {
  let item;
  try {
    ({ data: item } = await client.request(repositoryPath + '/items', {
      organization: true,
      query: { path: '/' + filename, includeContent: true, '$format': 'json' },
    }));
  } catch (error) {
    if (error instanceof AzureDevOpsError && error.upstreamStatus === 404) return undefined;
    throw error;
  }

  try {
    return JSON.parse(item.content.replace(/^\uFEFF/, ''));
  } catch {
    throw invalidManifest(filename, pipelineId);
  }
}

function invalidManifest(filename, pipelineId) {
  return invalidResponse(filename + ' tiene un formato inválido en el pipeline ' + pipelineId + '.');
}

function readMetadata(manifest, pipelineId) {
  if (manifest === undefined) return {};
  if (!isRecord(manifest)) throw invalidManifest('qa-portal.json', pipelineId);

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

async function getPipelineRepository(client, pipelineId, configuration, buildDefinition = undefined) {
  const yamlPath = configuration?.path;
  let repository = configuration?.repository;

  if (!isText(repository?.id) || !isText(repository?.type) || (configuration.type === 'yaml' && !isText(yamlPath))) {
    const definition = buildDefinition ?? (await client.request('_apis/build/definitions/' + pipelineId)).data;
    repository = definition?.repository ?? repository;
  }

  return repository;
}

function getAzureRepositoryPath(repository) {
  if (isText(repository?.id) && isText(repository.type) && AZURE_GIT_TYPES.has(repository.type.toLowerCase())) {
    return '_apis/git/repositories/' + encodeURIComponent(repository.id);
  }
}

/** @returns {Promise<import('../types/qaHub').AutomationSuite>} */
async function loadSuite(client, pipeline, lastRun) {
  const { data: detail } = await client.request('_apis/pipelines/' + pipeline.id);
  let repository = await getPipelineRepository(client, pipeline.id, detail?.configuration);
  const repositoryPath = getAzureRepositoryPath(repository);

  let metadata = {};
  let testCases = [];
  if (repositoryPath) {
    const [{ data: info }, manifest, inventory] = await Promise.all([
      client.request(repositoryPath, { organization: true }),
      readRepoJson(client, repositoryPath, 'qa-portal.json', pipeline.id),
      readRepoJson(client, repositoryPath, 'test-inventory.json', pipeline.id),
    ]);

    if (!isText(info?.id) || !isText(info.name)) {
      throw invalidResponse('Azure DevOps devolvió un repositorio inválido para el pipeline ' + pipeline.id + '.');
    }
    repository = info;
    metadata = readMetadata(manifest, pipeline.id);
    testCases = readTestCases(inventory, pipeline.id);
  }

  return {
    pipelineId: pipeline.id,
    pipelineName: pipeline.name,
    folder: normalizeQaFolder(pipeline.folder),
    repositoryId: isText(repository?.id) ? repository.id : '',
    repositoryName: isText(repository?.name) ? repository.name : '',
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

async function loadLatestRuns(client, pipelines) {
  /** @type {Map<number, NonNullable<import('../types/qaHub').AutomationSuite['lastRun']>>} */
  const latestRuns = new Map();
  for (let i = 0; i < pipelines.length; i += BUILD_BATCH_SIZE) {
    const pipelineIds = pipelines.slice(i, i + BUILD_BATCH_SIZE).map((pipeline) => pipeline.id);
    const builds = await client.list('_apis/build/builds', {
      query: {
        definitions: pipelineIds.join(','),
        statusFilter: 'completed',
        maxBuildsPerDefinition: 1,
        queryOrder: 'finishTimeDescending',
      },
    });
    for (const build of builds) {
      const pipelineId = build.definition?.id;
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
  let cached;
  let pending;
  const folder = normalizeQaFolder(config.qaFolder).toLowerCase();
  const isQaFolder = (candidate) => normalizeQaFolder(candidate).toLowerCase() === folder;

  async function getQaPipeline(pipelineId) {
    let detail;
    try {
      ({ data: detail } = await client.request('_apis/pipelines/' + pipelineId));
    } catch (error) {
      if (error instanceof AzureDevOpsError && error.upstreamStatus === 404) return null;
      throw error;
    }

    if (detail?.id !== pipelineId || typeof detail.folder !== 'string') {
      throw invalidResponse('Azure DevOps devolvió un detalle de pipeline inválido.');
    }
    return isQaFolder(detail.folder) ? detail : null;
  }

  /** @returns {Promise<{ disabled: boolean, parameters: import('../types/qaHub').PipelineParameterOption[] } | null>} */
  async function getPipelineForRun(pipelineId) {
    const detail = await getQaPipeline(pipelineId);
    if (!detail) return null;
    const { data: definition } = await client.request('_apis/build/definitions/' + pipelineId);
    if (definition?.queueStatus === 'disabled') return { disabled: true, parameters: [] };

    const repository = await getPipelineRepository(client, pipelineId, detail.configuration, definition);
    const repositoryPath = getAzureRepositoryPath(repository);
    if (!repositoryPath) return { disabled: false, parameters: [] };

    const manifest = await readRepoJson(client, repositoryPath, 'qa-portal.json', pipelineId);
    return { disabled: false, parameters: readMetadata(manifest, pipelineId).parameters ?? [] };
  }

  async function listQaPipelines() {
    return (await client.list('_apis/pipelines', { query: { '$top': 100 } })).filter((pipeline) => {
      if (!Number.isSafeInteger(pipeline?.id) || !isText(pipeline.name) || typeof pipeline.folder !== 'string') {
        throw invalidResponse('Azure DevOps devolvió un pipeline inválido.');
      }
      return isQaFolder(pipeline.folder);
    });
  }

  /** @returns {Promise<import('../types/qaHub').CatalogResponse>} */
  async function loadCatalog() {
    const pipelines = await listQaPipelines();

    const [suites, agentsStatus] = await Promise.all([
      loadLatestRuns(client, pipelines).then((latestRuns) => mapInBatches(pipelines, REQUEST_BATCH_SIZE, (pipeline) => (
        loadSuite(client, pipeline, latestRuns.get(pipeline.id))
      ))),
      loadAgentsStatus(client),
    ]);

    const now = Date.now();
    const response = { suites, agentsStatus, cachedAt: new Date(now).toISOString() };
    cached = { response, expiresAt: now + config.catalogTtlMs };
    return response;
  }

  /** @returns {Promise<import('../types/qaHub').CatalogResponse>} */
  async function getCatalog({ refresh = false } = {}) {
    if (pending) return pending;
    if (!refresh && cached && Date.now() < cached.expiresAt) return cached.response;

    pending = loadCatalog().finally(() => { pending = undefined; });
    return pending;
  }

  return { getCatalog, getQaPipeline, getPipelineForRun, listQaPipelines };
}

module.exports = { createQaHubService };
