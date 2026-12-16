class AzureDevOpsConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AzureDevOpsConfigError';
  }
}

function readMilliseconds(value, name, defaultValue) {
  if (!value?.trim()) return defaultValue;

  const milliseconds = Number(value);
  if (!Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > 2_147_483_647) {
    throw new AzureDevOpsConfigError(`${name} debe ser un número entero positivo de hasta 2147483647 ms.`);
  }

  return milliseconds;
}

function normalizeQaFolder(value) {
  return '\\' + value.trim().split(/[\\/]+/).filter(Boolean).join('\\');
}

function readAzureDevOpsConfig(env = process.env) {
  const requiredKeys = ['ADO_ORG_URL', 'ADO_PROJECT', 'ADO_PAT', 'ADO_QA_FOLDER'];
  const missingKeys = requiredKeys.filter((key) => !env[key]?.trim());
  if (missingKeys.length > 0) {
    throw new AzureDevOpsConfigError(`Falta configurar ${missingKeys.join(', ')}.`);
  }

  let url;
  try {
    url = new URL(env.ADO_ORG_URL.trim());
  } catch {
    throw new AzureDevOpsConfigError('ADO_ORG_URL debe ser una URL HTTPS válida de la organización.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new AzureDevOpsConfigError('ADO_ORG_URL debe ser una URL HTTPS sin credenciales, consulta ni fragmento.');
  }

  const project = env.ADO_PROJECT.trim();
  if (project === '.' || project === '..' || /[/\\]/.test(project)) {
    throw new AzureDevOpsConfigError('ADO_PROJECT debe contener el nombre o ID del proyecto.');
  }

  return {
    organizationUrl: url.href.replace(/\/+$/, ''),
    project,
    pat: env.ADO_PAT.trim(),
    qaFolder: normalizeQaFolder(env.ADO_QA_FOLDER),
    catalogTtlMs: readMilliseconds(env.ADO_CATALOG_TTL_MS, 'ADO_CATALOG_TTL_MS', 300_000),
    requestTimeoutMs: readMilliseconds(env.ADO_REQUEST_TIMEOUT_MS, 'ADO_REQUEST_TIMEOUT_MS', 10_000),
  };
}

module.exports = { AzureDevOpsConfigError, normalizeQaFolder, readAzureDevOpsConfig };
