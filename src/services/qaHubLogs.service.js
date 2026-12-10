const { createWriteStream } = require('node:fs');
const { mkdtemp, rm, rmdir, stat } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { AzureDevOpsError } = require('./azureDevOps.service');
const { isAzureId, mapRunResult } = require('../utils/qaHubRun');

const PREVIEW_LINES = 200;
const PREVIEW_BYTES = 128 * 1024;
const ERROR_MARKER = '##[error]';
const REDACTED = '[REDACTADO]';
const LEVELS = new Map([['stage', 1], ['job', 2], ['task', 3]]);
const PRIVATE_KEY_START = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PRIVATE_KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;
const AUTHORIZATION = /(\b(?:proxy[-_]?)?authorization["']?\s*[:=]\s*["']?(?:(?:basic|bearer|token|negotiate)\s+)?)[^\s"'&,;<>\]}]+/gi;
const CREDENTIAL = /(\b(?:[a-z][a-z0-9]*_)*(?:password|passwd|pwd|(?:client|consumer)[_. -]?secret|(?:api|private|account|access|shared[_. -]?access|subscription)[_. -]?key|(?:system[_. -]?access|access|refresh|auth|bearer|session|github|npm)[_. -]?token|pat|token|secret)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"'&,;<>\]}]+)/gi;
const SECRET_COMMAND = /(##vso\[(?:task\.setsecret|task\.setvariable\b[^\]]*\bissecret\s*=\s*true)[^\]]*\]).*/gi;
const GENERIC_CHILD_FAILURE = /^(?:(?:one or more )?(?:child )?(?:steps?|tasks?|jobs?|stages?) (?:has |have )?failed|(?:job|stage) failed (?:because|due to) (?:one or more )?(?:steps?|tasks?|jobs?) failed)[.!]?$/i;

function createRedactor(pat) {
  const variants = pat ? [...new Set([pat, encodeURIComponent(pat), Buffer.from(':' + pat).toString('base64')])]
    .sort((a, b) => b.length - a.length) : [];
  return function forLog() {
    let insideKey = false;
    return (line) => {
      if (insideKey) {
        if (PRIVATE_KEY_END.test(line)) insideKey = false;
        return REDACTED;
      }
      const keyIndex = line.search(PRIVATE_KEY_START);
      if (keyIndex >= 0) {
        insideKey = !PRIVATE_KEY_END.test(line.slice(keyIndex));
        line = line.slice(0, keyIndex) + REDACTED;
      }
      line = line
        .replace(AUTHORIZATION, '$1' + REDACTED)
        .replace(/(\b(?:set-)?cookie["']?\s*[:=]\s*).*/gi, '$1' + REDACTED)
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/_=.-]{8,}/gi, '$1 ' + REDACTED)
        .replace(CREDENTIAL, '$1' + REDACTED)
        .replace(SECRET_COMMAND, '$1' + REDACTED)
        .replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s/?#]+@/gi, '$1' + REDACTED + '@')
        .replace(/([?&]sig=)[^&#\s"']+/gi, '$1' + REDACTED)
        .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, REDACTED)
        .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[A-Za-z0-9_-]{12,}/g, REDACTED);
      for (const secret of variants) line = line.replaceAll(secret, REDACTED);
      return line;
    };
  };
}

function safeText(value, newRedactor) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return value.trim().split(/\r?\n/).map(newRedactor()).join('\n');
}

function headerText(value) {
  return value.replace(/[\x00-\x1f\x7f]/g, ' ');
}

function isMissing(error) {
  return error instanceof AzureDevOpsError && [404, 410].includes(error.upstreamStatus);
}

async function getOptionalJson(client, path, signal) {
  try {
    return (await client.request(path, { signal })).data;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function invalidResponse(message) {
  return new AzureDevOpsError(message, { code: 'ADO_INVALID_RESPONSE' });
}

async function loadIndex(client, runId, signal) {
  const data = await getOptionalJson(client, '_apis/build/builds/' + runId + '/logs', signal);
  if (data === null) return new Map();
  const items = Array.isArray(data) ? data : data?.value;
  if (!Array.isArray(items)) throw invalidResponse('Azure DevOps devolvió un índice de logs inválido.');

  return new Map(items.filter((item) => isAzureId(item?.id)).map((item) => [item.id, {
    logId: item.id,
    ...(Number.isSafeInteger(item.lineCount) && item.lineCount >= 0 ? { lineCount: item.lineCount } : {}),
  }]));
}

function recordType(record) {
  return typeof record.type === 'string' ? record.type.toLowerCase() : '';
}

function messageKey(message) {
  return message.replace(/^##\[error\]\s*/i, '').replace(/\s+/g, ' ').trim();
}

function describeTimeline(records, index, newRedactor) {
  const byId = new Map(records.filter((record) => record?.id).map((record) => [record.id, record]));
  const details = records.filter((record) => record && LEVELS.has(recordType(record))).map((record, position) => {
    const type = recordType(record);
    const names = {};
    const parents = new Set();
    for (let current = record; current && !parents.has(current); current = byId.get(current.parentId)) {
      parents.add(current);
      const level = recordType(current);
      if (LEVELS.has(level) && !names[level]) {
        names[level] = safeText(current.name, newRedactor) ?? safeText(current.identifier, newRedactor)
          ?? safeText(current.task?.name, newRedactor);
      }
    }
    parents.delete(record);
    const issues = Array.isArray(record.issues) ? record.issues.filter((issue) => issue?.type === 'error') : [];
    const messages = [...new Set(issues.map((issue) => safeText(issue.message, newRedactor)).filter(Boolean))];
    const result = mapRunResult(record.result);
    const hasErrors = issues.length > 0 || record.errorCount > 0;
    const isFailure = result === 'failed' || (hasErrors && (type !== 'task' || result === 'partiallySucceeded'));
    const finishedAt = typeof record.finishTime === 'string' ? Date.parse(record.finishTime) : NaN;
    const name = names[type] ?? ({ stage: 'Etapa', job: 'Trabajo', task: 'Paso' })[type];
    return {
      record, parents, messages, isFailure, level: LEVELS.get(type),
      failure: {
        id: safeText(record.id, newRedactor) ?? type + '-' + (position + 1),
        name, ...names,
        ...(Number.isSafeInteger(record.attempt) && record.attempt > 0 ? { attempt: record.attempt } : {}),
        ...(Number.isFinite(finishedAt) ? { finishedAt: new Date(finishedAt).toISOString() } : {}),
        ...(index.has(record.log?.id) ? { logId: record.log.id } : {}),
      },
    };
  });

  const labels = new Map();
  const descendants = new Map();
  for (const detail of details) {
    const { logId } = detail.failure;
    if (logId !== undefined && (labels.get(logId)?.level ?? 0) < detail.level) labels.set(logId, detail);
    if (!detail.isFailure) continue;
    for (const parent of detail.parents) {
      if (!descendants.has(parent)) descendants.set(parent, new Set());
      for (const message of detail.messages) descendants.get(parent).add(messageKey(message));
    }
  }

  const failures = [];
  const usedIds = new Set();
  for (const { record, failure, messages, isFailure, level } of details) {
    if (!isFailure) continue;
    const childErrors = descendants.get(record);
    const ownMessages = childErrors && level < LEVELS.get('task')
      ? messages.filter((message) => !childErrors.has(messageKey(message)) && !GENERIC_CHILD_FAILURE.test(messageKey(message)))
      : messages;
    if (childErrors && level < LEVELS.get('task') && ownMessages.length === 0) continue;
    let { id } = failure;
    if (usedIds.has(id)) {
      const base = id + '-' + (failure.attempt ?? failures.length + 1);
      id = base;
      for (let suffix = 2; usedIds.has(id); suffix += 1) id = base + '-' + suffix;
    }
    usedIds.add(id);
    failures.push({ ...failure, id, messages: ownMessages });
  }

  return { labels, failures };
}

async function loadLogDetails(client, build, newRedactor, signal) {
  const [index, timeline] = await Promise.all([
    loadIndex(client, build.id, signal),
    getOptionalJson(client, '_apis/build/builds/' + build.id + '/timeline', signal),
  ]);
  if (timeline !== null && !Array.isArray(timeline?.records)) {
    throw invalidResponse('Azure DevOps devolvió un Timeline inválido para los logs.');
  }
  const { labels, failures } = describeTimeline(timeline?.records ?? [], index, newRedactor);
  if (failures.length === 0 && Array.isArray(build.validationResults)) {
    const messages = [...new Set(build.validationResults.filter((entry) => entry?.result === 'error')
      .map((entry) => safeText(entry.message, newRedactor)).filter(Boolean))];
    if (messages.length) failures.push({ id: 'build-' + build.id, name: 'Validación del build', messages });
  }
  return {
    failures,
    logs: [...index.values()].map((item) => {
      const meta = labels.get(item.logId)?.failure;
      return { ...item, name: meta?.name ?? 'Log #' + item.logId, meta };
    }),
  };
}

async function* readLogLines(client, runId, logId, signal) {
  let pending = '';
  const path = '_apis/build/builds/' + runId + '/logs/' + logId;
  for await (const chunk of client.readText(path, { signal })) {
    let start = 0;
    for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n', start)) {
      const line = pending + chunk.slice(start, end);
      pending = '';
      start = end + 1;
      yield line.endsWith('\r') ? [line.slice(0, -1), '\r\n'] : [line, '\n'];
    }
    pending += chunk.slice(start);
  }
  if (pending) yield [pending, ''];
}

function markerTimestamp(line, marker) {
  const prefix = line.slice(0, marker).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const value = /(?:^|[\s\[])(\d{4}-\d{2}-\d{2})[T ]((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?)(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)(?=$|[\]\s])/i
    .exec(prefix);
  if (!value) return undefined;
  const [, day, time, zone] = value;
  const calendarDate = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== day) return undefined;
  const timestamp = Date.parse(day + 'T' + time + zone.toUpperCase());
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined;
}

function clipUtf8(text, bytes, fromEnd = false) {
  if (Buffer.byteLength(text) <= bytes) return text;
  if (bytes <= 0) return '';
  const buffer = Buffer.from(text);
  if (fromEnd) {
    let start = buffer.length - bytes;
    while ((buffer[start] & 0xc0) === 0x80) start += 1;
    return buffer.toString('utf8', start);
  }
  let end = bytes;
  while ((buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.toString('utf8', 0, end);
}

async function previewLog(client, runId, logId, newRedactor, signal) {
  const lines = [];
  const redact = newRedactor();
  let bytes = 0;
  let anchored = false;
  let truncated = false;
  let errorAt;

  function dropOldest() {
    bytes -= lines.shift().bytes + (lines.length ? 1 : 0);
    truncated = true;
  }

  try {
    for await (const [raw] of readLogLines(client, runId, logId, signal)) {
      let text = redact(raw);
      const marker = anchored ? -1 : raw.indexOf(ERROR_MARKER);
      if (marker >= 0) {
        anchored = true;
        errorAt = markerTimestamp(raw, marker);
        while (lines.length && (lines.length >= PREVIEW_LINES / 2 || bytes > PREVIEW_BYTES / 2)) dropOldest();
        const available = PREVIEW_BYTES - bytes - (lines.length ? 1 : 0);
        if (Buffer.byteLength(text) > available && text.includes(ERROR_MARKER)) {
          text = text.slice(Math.max(0, text.indexOf(ERROR_MARKER) - 120));
          truncated = true;
        }
      }

      if (anchored) {
        const available = PREVIEW_BYTES - bytes - (lines.length ? 1 : 0);
        if (lines.length >= PREVIEW_LINES || available < 0 || (available === 0 && text)) {
          truncated = true;
          break;
        }
        const part = clipUtf8(text, available);
        if (part !== text) truncated = true;
        text = part;
      } else {
        const part = clipUtf8(text, PREVIEW_BYTES, true);
        if (part !== text) truncated = true;
        text = part;
      }

      const size = Buffer.byteLength(text);
      while (lines.length && (lines.length >= PREVIEW_LINES || bytes + size + 1 > PREVIEW_BYTES)) dropOldest();
      bytes += size + (lines.length ? 1 : 0);
      lines.push({ text, bytes: size });
    }
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (!lines.length) return null;
  return { runId, logId, text: lines.map((entry) => entry.text).join('\n'), truncated, ...(errorAt ? { errorAt } : {}) };
}

function blockHeader(item) {
  const { meta, logId, name } = item;
  const context = [
    meta?.stage && 'Etapa: ' + meta.stage,
    meta?.job && 'Job: ' + meta.job,
    meta?.task && 'Paso: ' + meta.task,
    meta?.attempt && 'Intento: ' + meta.attempt,
  ].filter(Boolean);
  return '\n--- Log #' + logId + ' · ' + headerText([name, ...context].join(' · ')) + ' ---\n';
}

async function prepareDownload(client, build, pipelineName, logs, newRedactor, signal) {
  if (!logs.length) return null;
  signal?.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'qa-hub-logs-'));
  const file = join(directory, 'pipeline.txt');
  const cleanup = async () => {
    await rm(file, { force: true });
    await rmdir(directory);
  };
  let available = 0;

  async function* contents() {
    yield 'Build #' + build.id + '\nPipeline #' + build.definition.id + ' · ' + headerText(pipelineName) + '\n';
    // Un solo log activo a la vez. La respuesta se ofrece después de leer el último bloque.
    for (const item of logs) {
      signal?.throwIfAborted();
      yield blockHeader(item);
      const redact = newRedactor();
      let hasContent = false;
      let batch = '';
      try {
        for await (const [raw, ending] of readLogLines(client, build.id, item.logId, signal)) {
          hasContent = true;
          batch += redact(raw) + ending;
          if (batch.length >= 32 * 1024) {
            yield batch;
            batch = '';
          }
        }
      } catch (error) {
        if (!isMissing(error) || hasContent) throw error;
      }
      if (batch) yield batch;
      if (hasContent) available += 1;
      else yield '[Log no disponible]\n';
    }
  }

  try {
    await pipeline(Readable.from(contents()), createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
    if (available) return { file, size: (await stat(file)).size, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
  await cleanup();
  return null;
}

function createQaHubLogsService(client, pat) {
  const newRedactor = createRedactor(pat);
  return {
    async summarize(build) {
      const { failures, logs } = await loadLogDetails(client, build, newRedactor);
      return { runId: build.id, failures, logs: logs.map(({ logId, name, lineCount }) => ({
        logId, name, ...(lineCount !== undefined ? { lineCount } : {}),
      })) };
    },
    async preview(build, logId) {
      const logs = await loadIndex(client, build.id);
      if (!logs.has(logId)) return null;
      return previewLog(client, build.id, logId, newRedactor);
    },
    async download(build, pipelineName, signal) {
      const { logs } = await loadLogDetails(client, build, newRedactor, signal);
      return prepareDownload(client, build, safeText(pipelineName, newRedactor) ?? 'Sin nombre', logs, newRedactor, signal);
    },
  };
}

module.exports = { createQaHubLogsService };
