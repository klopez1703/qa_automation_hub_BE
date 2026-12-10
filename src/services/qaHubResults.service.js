const { AzureDevOpsError } = require('./azureDevOps.service');
const mapInBatches = require('../utils/mapInBatches');

const TEST_PAGE_SIZE = 100;
const TEST_RUN_BATCH_SIZE = 5;

/** @type {Map<string, import('../types/qaHub').ExecutedTestCaseResult['outcome']>} */
const OUTCOMES = new Map([
  ['passed', 'Passed'],
  ['failed', 'Failed'],
  ['timeout', 'Failed'],
  ['error', 'Failed'],
  ['skipped', 'Skipped'],
  ['notexecuted', 'Skipped'],
  ['notapplicable', 'Skipped'],
  ['notimpacted', 'Skipped'],
  ['blocked', 'Skipped'],
]);

function invalidTestResponse(message) {
  return new AzureDevOpsError(message, { code: 'ADO_INVALID_RESPONSE' });
}

async function readTestPages(client, path, query = {}) {
  const records = new Map();
  let skip = 0;

  while (true) {
    const { data } = await client.request(path, {
      query: { ...query, '$skip': skip, '$top': TEST_PAGE_SIZE },
    });
    if (!Array.isArray(data?.value)) {
      throw invalidTestResponse('Azure DevOps devolvió una lista de pruebas inválida.');
    }

    const page = data.value;
    if (page.length === 0) break;
    const previousSize = records.size;
    for (const entry of page) {
      if (!Number.isSafeInteger(entry?.id) || entry.id < 1) {
        throw invalidTestResponse('Azure DevOps devolvió una prueba sin identificador válido.');
      }
      records.set(entry.id, entry);
    }
    if (previousSize === records.size) {
      throw invalidTestResponse('Azure DevOps repitió una página de resultados de pruebas.');
    }
    if (page.length < TEST_PAGE_SIZE) break;
    skip += page.length;
  }

  return [...records.values()];
}

const optionalText = (value) => typeof value === 'string' && value.trim() ? value : undefined;

/** @returns {import('../types/qaHub').ExecutedTestCaseResult} */
function mapTestResult(result) {
  const caseId = result.testCase?.id;
  const elapsedMs = Date.parse(result.completedDate) - Date.parse(result.startedDate);
  const reportedMs = result.durationInMs;

  return {
    testCaseId: typeof caseId === 'number' && Number.isSafeInteger(caseId) && caseId > 0
      ? String(caseId)
      : optionalText(caseId),
    title: optionalText(result.testCaseTitle) ?? optionalText(result.testCase?.name) ??
      optionalText(result.automatedTestName) ?? 'Caso ' + result.id,
    outcome: OUTCOMES.get(optionalText(result.outcome)?.trim().toLowerCase()) ?? 'Inconclusive',
    durationMs: Number.isFinite(reportedMs) && reportedMs >= 0 ? reportedMs : Math.max(0, elapsedMs || 0),
    errorMessage: optionalText(result.errorMessage),
    stackTrace: optionalText(result.stackTrace),
  };
}

async function loadTestResults(client, build) {
  // List admite buildUri sin acotar el historial por la fecha de modificación del resultado.
  const buildUri = optionalText(build.uri) ?? 'vstfs:///Build/Build/' + build.id;
  const testRuns = (await readTestPages(client, '_apis/test/runs', { buildUri })).filter((testRun) => {
    const linkedId = testRun.build?.id;
    return linkedId === undefined || linkedId === null || String(linkedId) === String(build.id);
  });

  const results = await mapInBatches(testRuns, TEST_RUN_BATCH_SIZE, async ({ id }) => {
    const pageResults = await readTestPages(client, '_apis/test/runs/' + id + '/results');
    return pageResults.map(mapTestResult);
  });
  return results.flat();
}

async function loadArtifacts(client, runId) {
  const artifacts = await client.list('_apis/build/builds/' + runId + '/artifacts');
  const downloadable = [];
  for (const artifact of artifacts) {
    const name = optionalText(artifact?.name);
    const downloadUrl = optionalText(artifact?.resource?.downloadUrl);
    if (!name || !downloadUrl || !URL.canParse(downloadUrl)) continue;
    const url = new URL(downloadUrl);
    if (url.protocol === 'https:' && !url.username && !url.password) {
      downloadable.push({ name, downloadUrl });
    }
  }
  return downloadable;
}

/** @returns {Promise<Pick<import('../types/qaHub').RunDetailResponse, 'summary' | 'testResults' | 'artifacts'>>} */
async function loadRunResults(client, build, includeArtifacts) {
  const [testResults, artifacts] = build.status === 'completed' ? await Promise.all([
    loadTestResults(client, build),
    includeArtifacts ? loadArtifacts(client, build.id) : [],
  ]) : [[], []];

  const summary = { total: testResults.length, passed: 0, failed: 0, skipped: 0 };
  for (const test of testResults) {
    if (test.outcome === 'Passed') summary.passed += 1;
    if (test.outcome === 'Failed') summary.failed += 1;
    if (test.outcome === 'Skipped') summary.skipped += 1;
  }
  return { summary, testResults, artifacts };
}

module.exports = { loadRunResults };
