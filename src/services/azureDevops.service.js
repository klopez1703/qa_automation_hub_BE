// backend/src/services/azureDevops.service.js
const ORG_URL = process.env.AZURE_DEVOPS_ORG_URL;
const PAT = process.env.AZURE_DEVOPS_PAT;
const API_VERSION = '7.1';

function getAuthHeaders() {
  const encoded = Buffer.from(`:${PAT}`).toString('base64');
  return {
    Authorization: `Basic ${encoded}`,
    'Content-Type': 'application/json',
  };
}

async function triggerPipelineRun({ project, pipelineId, branch, environment, tags, workers }) {
  const url = `${ORG_URL}/${encodeURIComponent(project)}/_apis/pipelines/${pipelineId}/runs?api-version=${API_VERSION}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({
      resources: {
        repositories: {
          self: { refName: `refs/heads/${branch}` },
        },
      },
      templateParameters: {
        environment,
        tags: Array.isArray(tags) ? tags.join(',') : tags,
        workers: String(workers || 2),
      },
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Azure DevOps error (${response.status}): ${errText}`);
  }

  return response.json();
}

async function listBuilds(project, statusFilter = 'inProgress,notStarted') {
  const url = `${ORG_URL}/${encodeURIComponent(project)}/_apis/build/builds?statusFilter=${statusFilter}&$top=20&api-version=${API_VERSION}`;
  const response = await fetch(url, { headers: getAuthHeaders() });
  if (!response.ok) throw new Error(`Error consultando builds: ${response.status}`);
  const data = await response.json();
  return data.value || [];
}

async function cancelBuild(project, buildId) {
  const url = `${ORG_URL}/${encodeURIComponent(project)}/_apis/build/builds/${buildId}?api-version=${API_VERSION}`;
  const response = await fetch(url, {
    method: 'PATCH',
    headers: getAuthHeaders(),
    body: JSON.stringify({ status: 'cancelling' }),
  });
  if (!response.ok) throw new Error(`Error cancelando build: ${response.status}`);
  return response.json();
}

module.exports = {
  triggerPipelineRun,
  listBuilds,
  cancelBuild,
};