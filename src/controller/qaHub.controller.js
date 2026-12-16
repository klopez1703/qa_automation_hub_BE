const { createReadStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const prisma = require('../config/db');
const { AzureDevOpsConfigError, readAzureDevOpsConfig } = require('../config/azureDevOps');
const { AzureDevOpsError, createAzureDevOpsClient } = require('../services/azureDevOps.service');
const { createQaHubService } = require('../services/qaHub.service');
const { QaHubRunError, readRunId, readLogId, readRunsQuery, readTriggerRequest, createQaHubRunService } = require('../services/qaHubRuns.service');
const { hasPermission } = require('../utils/permission');

let qaHub;

function getQaHub() {
  if (!qaHub) {
    const config = readAzureDevOpsConfig();
    const client = createAzureDevOpsClient(config);
    const catalog = createQaHubService(config, client);
    const runs = createQaHubRunService({
      config,
      client,
      getAuthorizedPipeline: catalog.getAuthorizedPipeline,
      getPipelineForRun: catalog.getPipelineForRun,
      listAuthorizedPipelines: catalog.listAuthorizedPipelines,
      audit: prisma.qaHubRunAudit,
    });
    qaHub = { ...catalog, ...runs };
  }
  return qaHub;
}

function sendQaHubError(res, error) {
  if (error instanceof QaHubRunError) return res.status(error.status).json({ error: error.message });
  if (error instanceof AzureDevOpsConfigError) return res.status(503).json({ error: error.message });
  if (error instanceof AzureDevOpsError) {
    if (error.code === 'ADO_TIMEOUT') return res.status(504).json({ error: error.message });
    if (error.upstreamStatus === 429 || error.upstreamStatus === 503) {
      if (/^\d+$/.test(error.retryAfter ?? '')) res.set('Retry-After', error.retryAfter);
      return res.status(503).json({ error: error.message });
    }
    return res.status(502).json({ error: error.message });
  }
  throw error;
}

async function getCatalog(req, res) {
  const { refresh } = req.query;
  if (refresh !== undefined && refresh !== 'true' && refresh !== 'false') {
    return res.status(400).json({ error: 'refresh debe ser true o false.' });
  }

  try {
    const catalog = await getQaHub().getCatalog(req.user, { refresh: refresh === 'true' });
    return res.set('Cache-Control', 'private, no-store').json(catalog);
  } catch (error) {
    return sendQaHubError(res, error);
  }
}

async function triggerRun(req, res) {
  try {
    const request = readTriggerRequest(req.body);
    const run = await getQaHub().triggerRun(request, req.user);
    return res.json(run);
  } catch (error) {
    return sendQaHubError(res, error);
  }
}

async function listRuns(req, res) {
  try {
    const query = readRunsQuery(req.query);
    const runs = await getQaHub().listRuns(query, req.user);
    return res.set('Cache-Control', 'private, no-store').json(runs);
  } catch (error) {
    return sendQaHubError(res, error);
  }
}

async function getRunResults(req, res) {
  try {
    const runId = readRunId(req.params.runId);
    const includeArtifacts = hasPermission(req.user, 'EVIDENCIA_DESCARGAR');
    const detail = await getQaHub().getRunResults(runId, req.user, { includeArtifacts });
    return res.set('Cache-Control', 'private, no-store').json(detail);
  } catch (error) {
    return sendQaHubError(res, error);
  }
}

async function getRunLogs(req, res) {
  try {
    const runId = readRunId(req.params.runId);
    return res.json(await getQaHub().getRunLogs(runId, req.user));
  } catch (error) {
    return sendQaHubError(res, error);
  }
}

async function getRunLogPreview(req, res) {
  try {
    const runId = readRunId(req.params.runId);
    const logId = readLogId(req.params.logId);
    return res.json(await getQaHub().getRunLogPreview(runId, logId, req.user));
  } catch (error) {
    return sendQaHubError(res, error);
  }
}

async function downloadRunLogs(req, res) {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableFinished) controller.abort();
  };
  if (res.destroyed) return;
  res.once('close', onClose);
  let download;

  try {
    const runId = readRunId(req.params.runId);
    download = await getQaHub().downloadRunLogs(runId, req.user, controller.signal);
    controller.signal.throwIfAborted();
    res.set({
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="pipeline-' + runId + '.txt"',
      'Content-Length': String(download.size),
    });
    await pipeline(createReadStream(download.file), res, { signal: controller.signal });
  } catch (error) {
    if (!controller.signal.aborted && !res.destroyed) return sendQaHubError(res, error);
  } finally {
    res.removeListener('close', onClose);
    await download?.cleanup();
  }
}

async function cancelRun(req, res) {
  try {
    const runId = readRunId(req.params.runId);
    const cancellation = await getQaHub().cancelRun(runId, req.user);
    return res.json(cancellation);
  } catch (error) {
    return sendQaHubError(res, error);
  }
}

module.exports = { getCatalog, triggerRun, listRuns, getRunResults, cancelRun, getRunLogs, getRunLogPreview, downloadRunLogs };
