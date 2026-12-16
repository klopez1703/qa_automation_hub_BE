const { readAzureDevOpsConfig } = require('../config/azureDevOps');

/** @typedef {{ method?: string, query?: Record<string, string | number | boolean | null | undefined>, body?: unknown, organization?: boolean, signal?: AbortSignal }} RequestOptions */

class AzureDevOpsError extends Error {
  /**
   * @param {string} message
   * @param {{ code: string, upstreamStatus?: number, retryAfter?: string }} details
   */
  constructor(message, { code, upstreamStatus, retryAfter }) {
    super(message);
    this.name = 'AzureDevOpsError';
    this.code = code;
    this.upstreamStatus = upstreamStatus;
    this.retryAfter = retryAfter;
  }
}

function createAzureDevOpsClient(config = readAzureDevOpsConfig(), fetchImpl = globalThis.fetch) {
  const projectUrl = `${config.organizationUrl}/${encodeURIComponent(config.project)}`;
  const authorization = `Basic ${Buffer.from(`:${config.pat}`).toString('base64')}`;

  function connectionError(timeout, signal) {
    signal?.throwIfAborted();
    if (timeout.aborted) {
      return new AzureDevOpsError('Azure DevOps excedió el tiempo de espera.', { code: 'ADO_TIMEOUT' });
    }
    return new AzureDevOpsError('No se pudo conectar con Azure DevOps.', { code: 'ADO_CONNECTION_ERROR' });
  }

  /** @param {string} path @param {RequestOptions} options @param {string} accept */
  async function openResponse(path, { method = 'GET', query = {}, body, organization = false, signal }, accept) {
    signal?.throwIfAborted();
    const baseUrl = organization ? config.organizationUrl : projectUrl;
    const url = new URL(`${baseUrl}/${path}`);

    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    url.searchParams.set('api-version', '7.1');

    const headers = { Accept: accept, Authorization: authorization };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined) headers['Content-Type'] = 'application/json';

    const timeout = AbortSignal.timeout(config.requestTimeoutMs);
    const fetchSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;

    try {
      response = await fetchImpl(url, { method, headers, body: payload, redirect: 'manual', signal: fetchSignal });
      if (!response.ok) await response.body?.cancel();
    } catch {
      throw connectionError(timeout, signal);
    }

    if (!response.ok) {
      throw new AzureDevOpsError(`Azure DevOps respondió con HTTP ${response.status}.`, {
        code: 'ADO_HTTP_ERROR',
        upstreamStatus: response.status,
        retryAfter: response.headers.get('retry-after') ?? undefined,
      });
    }

    return { response, timeout };
  }

  /** @param {string} path @param {RequestOptions} [options] */
  async function request(path, options = {}) {
    const { response, timeout } = await openResponse(path, options, 'application/json');
    if (response.status === 204) return { data: null, headers: response.headers };

    let body;
    try {
      body = await response.text();
    } catch {
      throw connectionError(timeout, options.signal);
    }
    try {
      return { data: JSON.parse(body), headers: response.headers };
    } catch {
      throw new AzureDevOpsError('Azure DevOps devolvió una respuesta JSON inválida.', {
        code: 'ADO_INVALID_RESPONSE',
        upstreamStatus: response.status,
      });
    }
  }

  /** @param {string} path @param {{ signal?: AbortSignal }} [options] */
  async function* readText(path, { signal } = {}) {
    const { response, timeout } = await openResponse(path, { signal }, 'text/plain');
    if (!response.body || response.status === 204) return;
    const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (contentType !== 'text/plain') {
      await response.body.cancel().catch(() => {});
      throw new AzureDevOpsError('Azure DevOps devolvió un log con un formato inesperado.', {
        code: 'ADO_INVALID_RESPONSE',
        upstreamStatus: response.status,
      });
    }

    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body) {
        signal?.throwIfAborted();
        yield decoder.decode(chunk, { stream: true });
      }
      const tail = decoder.decode();
      if (tail) yield tail;
    } catch {
      throw connectionError(timeout, signal);
    }
  }

  /**
   * @param {string} path
   * @param {Pick<RequestOptions, 'query' | 'organization'> & { maxItems?: number }} [options]
   */
  async function list(path, { query = {}, maxItems = Infinity, ...options } = {}) {
    const items = [];
    const seenTokens = new Set();
    let continuationToken;

    do {
      const { data, headers } = await request(path, {
        ...options,
        query: { ...query, continuationToken },
      });
      if (!Array.isArray(data?.value)) {
        throw new AzureDevOpsError('Azure DevOps devolvió una lista inválida.', { code: 'ADO_INVALID_RESPONSE' });
      }
      items.push(...data.value);
      if (items.length >= maxItems) return items.slice(0, maxItems);
      continuationToken = headers.get('x-ms-continuationtoken');
      if (continuationToken && seenTokens.has(continuationToken)) {
        throw new AzureDevOpsError('Azure DevOps repitió el token de paginación.', { code: 'ADO_INVALID_RESPONSE' });
      }
      if (continuationToken) seenTokens.add(continuationToken);
    } while (continuationToken);

    return items;
  }

  return { request, list, readText };
}

module.exports = { AzureDevOpsError, createAzureDevOpsClient };
