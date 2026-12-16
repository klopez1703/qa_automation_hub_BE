const assert = require('node:assert/strict');
const { mkdtemp, readdir, rmdir } = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');

const PAT = 'qa-fixture-personal-access-token';
const JWT_SECRET = 'qa-fixture-portal-signing-secret';
const DATE = '2026-12-09T12:34:56.123Z';
const USER_PERMISSIONS = new Map([
  [1, ['PRUEBAS_EJECUTAR', 'EVIDENCIA_DESCARGAR']],
  [2, ['PRUEBAS_EJECUTAR']],
  [3, ['EVIDENCIA_DESCARGAR']],
]);
const nativeFetch = globalThis.fetch;

const failures = [
  { id: 'stage', type: 'Stage', name: 'Validación', result: 'failed', issues: [{ type: 'error', message: 'One or more jobs failed.' }] },
  { id: 'job', parentId: 'stage', type: 'Job', name: 'Preparar', result: 'failed', issues: [
    { type: 'error', message: 'No se pudo autenticar.' },
    { type: 'error', message: 'Password="credencial del job"' },
  ] },
  { id: 'phase', parentId: 'job', type: 'Phase', name: 'Antes de las pruebas' },
  { id: 'task-1', parentId: 'phase', type: 'Task', name: 'Instalar', result: 'failed', attempt: 2, finishTime: DATE, log: { id: 11 }, issues: [
    { type: 'warning', message: 'Advertencia de la tarea' },
    { type: 'error', message: 'No se pudo autenticar.' },
  ] },
  { id: 'task-2', parentId: 'job', type: 'Task', name: 'Preparar datos', result: 'succeededWithIssues', log: { id: 12 }, issues: [
    { type: 'error', message: 'Authorization: Basic ' + Buffer.from(':' + PAT).toString('base64') },
  ] },
  { id: 'task-3', parentId: 'job', type: 'Task', name: 'Checkout', result: 'succeeded', log: { id: 13 } },
  { id: 'task-4', parentId: 'job', type: 'Task', name: 'Advertencia', result: 'succeededWithIssues', issues: [
    { type: 'warning', message: 'Solo advertencia' },
  ] },
  { id: 'job-alone', parentId: 'stage', type: 'Job', name: 'Aprovisionar', result: 'failed' },
  { id: 'stage-alone', type: 'Stage', name: 'Publicar', result: 'failed', log: { id: 14 } },
];
const indexed = [{ id: 11, lineCount: 300 }, { id: 12 }, { id: 13 }, { id: 14 }];
const scenarios = new Map([
  [41, { records: failures, indexed, logs: new Map([
    [11, () => {
      const before = 'inicio\n'.repeat(180);
      const marker = '[worker] 2026-12-09T06:34:56.1234567-06:00 ##[error] fallo café secret=' + PAT + '\r\n';
      return chunked(before + marker + 'después 😃\r\n'.repeat(180), 7);
    }],
    [12, () => plain('##[error] fallo sin fecha\n')],
    [13, () => plain('Checkout correcto\nclient_secret: "valor de prueba"\n-----BEGIN PRIVATE KEY-----\ncontenido-privado-oculto\n-----END PRIVATE KEY-----\n')],
    [14, () => json({}, 404)],
  ]) }],
  [42, { result: 'partiallySucceeded', records: [], indexed: [{ id: 21 }], logs: new Map([
    [21, () => plain(Array.from({ length: 275 }, (_, index) => 'línea ' + index).join('\n'))],
  ]) }],
  [43, { timelineStatus: 404, indexed: [{ id: 31 }], validationResults: [
    { result: 'error', message: 'Autenticación inválida con PAT ' + PAT },
    { result: 'warning', message: 'Advertencia de validación' },
  ], logs: new Map([[31, () => plain('Error antes de arrancar')]]) }],
  [44, { timelineStatus: 204, indexStatus: 404, validationResults: [{ result: 'error', message: 'Error sin log' }] }],
  [45, { indexed: [{ id: 91 }, { id: 92 }] }],
  [46, { indexed: [{ id: 1 }, { id: 2 }], logs: new Map([
    [1, () => plain('Contenido que no debe salir')],
    [2, () => json({}, 429, { 'Retry-After': '9' })],
  ]) }],
  [47, { indexed: [{ id: 1 }], logs: new Map([[1, ({ signal }) => pendingLog(signal)]]) }],
  [48, { result: 'succeeded' }],
  [49, { result: 'canceled' }],
  [50, { status: 'inProgress' }],
  [51, { pipelineId: 9 }],
  [52, { indexed: [{ id: 1 }], logs: new Map([[1, () => plain('')]]) }],
  [53, { indexed: [{ id: 1 }], logs: new Map([
    [1, () => plain('previo\r\n2026-02-30T09:00:00Z ##[error] ' + '😃'.repeat(50_000) + '\r\nsiguiente')],
  ]) }],
  [54, { indexed: [{ id: 1 }], logs: new Map([[1, () => json({}, 403)]]) }],
  [55, { indexed: [{ id: 1 }], logs: new Map([[1, ({ signal }) => pendingLog(signal)]]) }],
  [56, { tests: true }],
  [57, { result: 'succeededWithIssues', records: [{ id: 'warning-as-error', type: 'Task', result: 'succeededWithIssues', issues: [{ type: 'error', message: 'Error tolerado' }] }] }],
  [58, { indexed: [{ id: 1 }], logs: new Map([[1, () => json({ unexpected: PAT })]]) }],
  [59, { timelineStatus: 503, indexed: [] }],
  [60, { indexed: [{ id: 1 }], logs: new Map([[1, () => plain('2026-12-09T12:00:00 ##[error] sin zona')]]) }],
]);

let server;
let address;
let tempRoot;
let providerCalls = [];
const aborted = new Set();
const fixtureErrors = [];
let largeConcurrent = 0;
let maxLargeConcurrent = 0;

function json(data, status = 200, headers) {
  return Response.json(data, { status, headers });
}

function plain(body) {
  return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

function chunked(text, length, track = false) {
  const bytes = Buffer.from(text);
  let offset = 0;
  return new Response(new ReadableStream({
    start() {
      if (track) maxLargeConcurrent = Math.max(maxLargeConcurrent, ++largeConcurrent);
    },
    pull(controller) {
      const end = Math.min(bytes.length, offset + length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
      if (offset === bytes.length) {
        if (track) largeConcurrent -= 1;
        controller.close();
      }
    },
    cancel() {
      if (track) largeConcurrent -= 1;
    },
  }), { headers: { 'content-type': 'text/plain' } });
}

function pendingLog(signal) {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('Lectura iniciada\n'));
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  }), { headers: { 'content-type': 'text/plain' } });
}

async function provider(url, options) {
  if (url.hostname !== 'azure.fixture.invalid') return nativeFetch(url, options);
  const endpoint = url.pathname.split('/_apis/')[1];
  const isText = /\/logs\/\d+$/.test(endpoint);
  try {
    assert.equal(url.searchParams.get('api-version'), '7.1');
    assert.equal(options.headers.Accept, isText ? 'text/plain' : 'application/json');
    assert.equal(options.headers.Authorization, 'Basic ' + Buffer.from(':' + PAT).toString('base64'));
    assert.equal(options.method, 'GET');
  } catch {
    fixtureErrors.push('Solicitud upstream fuera del contrato: ' + endpoint);
    return json({}, 400);
  }
  providerCalls.push(endpoint);

  if (endpoint === 'pipelines/7') return json({
    id: 7, name: 'Suite Web', folder: '\\QA',
    configuration: { repository: { id: 'repo-web', type: 'azureReposGit' } },
  });
  if (endpoint === 'pipelines/9') return json({ id: 9, name: 'Otra suite', folder: '\\FueraQA' });
  if (endpoint === 'git/repositories/repo-web') {
    return json({ id: 'repo-web', name: 'Repo Web', defaultBranch: 'refs/heads/main' });
  }
  if (endpoint === 'git/repositories/repo-web/items') {
    assert.equal(url.searchParams.get('path'), '/qa-portal.json');
    assert.equal(url.searchParams.get('versionDescriptor.versionType'), 'branch');
    assert.equal(url.searchParams.get('versionDescriptor.version'), 'main');
    return json({ content: JSON.stringify({ squad: 'Web QA' }) });
  }
  if (endpoint === 'test/runs') {
    const id = Number(url.searchParams.get('buildUri').split('/').at(-1));
    return json({ value: scenarios.get(id)?.tests ? [{ id: 1, build: { id } }] : [] });
  }
  if (endpoint === 'test/runs/1/results') return json({ value: [
    { id: 100, testCase: { id: 5 }, testCaseTitle: 'Ingreso', outcome: 'Failed', durationInMs: 21 },
  ] });

  const [, runId, suffix, logId] = /^build\/builds\/(\d+)(?:\/([^/]+))?(?:\/(\d+))?$/.exec(endpoint) ?? [];
  const id = Number(runId);
  const scenario = scenarios.get(id);
  if (!scenario) return json({}, 404);
  if (!suffix) return json({
    id, status: scenario.status ?? 'completed', result: scenario.result ?? 'failed',
    definition: { id: scenario.pipelineId ?? 7, name: 'Suite Web' },
    queueTime: DATE, startTime: DATE, finishTime: DATE, validationResults: scenario.validationResults,
  });
  if (suffix === 'timeline') {
    if (scenario.timelineStatus === 204) return new Response(null, { status: 204 });
    if (scenario.timelineStatus) return json({}, scenario.timelineStatus);
    return json({ records: scenario.records ?? [] });
  }
  if (suffix === 'artifacts') return json({ value: [
    { name: 'reporte', resource: { downloadUrl: 'https://azure.fixture.invalid/reporte' } },
  ] });
  if (suffix === 'logs' && !logId) {
    if (scenario.indexStatus) return json({}, scenario.indexStatus);
    return json({ value: scenario.indexed ?? [] });
  }
  if (suffix === 'logs') {
    options.signal.addEventListener('abort', () => aborted.add(id), { once: true });
    if (id === 45) {
      return logId === '91' ? chunked('Paso exitoso 😃\n'.repeat(140_000), 4096, true)
        : chunked('último bloque\n'.repeat(20_000), 4096, true);
    }
    return scenario.logs?.get(Number(logId))?.(options) ?? json({}, 404);
  }
  fixtureErrors.push('Ruta upstream inesperada: ' + endpoint);
  return json({}, 404);
}

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'qa-hub-log-test-'));
  Object.assign(process.env, {
    TEMP: tempRoot, TMP: tempRoot, TMPDIR: tempRoot,
    ADO_ORG_URL: 'https://azure.fixture.invalid/org', ADO_PROJECT: 'QA', ADO_PAT: PAT,
    ADO_QA_FOLDER: '\\QA', ADO_REQUEST_TIMEOUT_MS: '4000', JWT_SECRET,
  });
  globalThis.fetch = provider;
  const db = require.resolve('../src/config/db');
  require.cache[db] = {
    id: db, filename: db, loaded: true,
    exports: {
      user: { async findUnique({ where: { id } }) {
        const permissions = USER_PERMISSIONS.get(id);
        return permissions ? {
          active: true, role: { name: 'QA', permissions: permissions.map((action) => ({ action })) },
          squad: { id: 1, name: 'Web QA', active: true }, projects: [], extraPermissions: [],
        } : null;
      } },
    },
  };
  const app = express();
  app.use('/api/qa-hub', require('../src/routes/qaHub.routes'));
  app.use((error, req, res, next) => {
    fixtureErrors.push(error.code ?? error.name);
    res.status(500).json({ error: 'Prueba: error interno' });
  });
  await new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', resolve);
    server.once('error', reject);
  });
  address = 'http://127.0.0.1:' + server.address().port + '/api/qa-hub/runs/';
});

after(async () => {
  globalThis.fetch = nativeFetch;
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  if (tempRoot) {
    assert.deepEqual(await readdir(tempRoot), []);
    await rmdir(tempRoot);
  }
  assert.deepEqual(fixtureErrors, []);
});

function bearer(id) {
  return 'Bearer ' + jwt.sign({ id }, JWT_SECRET);
}

async function get(relative, user = 1) {
  const response = await nativeFetch(address + relative, {
    headers: user ? { Authorization: bearer(user) } : {},
  });
  return { response, body: response.headers.get('content-type')?.includes('application/json')
    ? await response.json() : await response.text() };
}

async function waitUntil(predicate) {
  const until = Date.now() + 2200;
  while (!await predicate()) {
    assert.ok(Date.now() < until, 'La condición no se cumplió a tiempo');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('el resumen funciona antes de Tests y conserva fallos propios de cada nivel', async () => {
  const { response, body } = await get('41/logs', 2);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(body.logs, [
    { logId: 11, name: 'Instalar', lineCount: 300 }, { logId: 12, name: 'Preparar datos' },
    { logId: 13, name: 'Checkout' }, { logId: 14, name: 'Publicar' },
  ]);
  assert.equal(body.runId, 41);
  assert.deepEqual(body.failures.map(({ id }) => id), ['job', 'task-1', 'task-2', 'job-alone', 'stage-alone']);
  assert.deepEqual(body.failures[0].messages, ['Password=[REDACTADO]']);
  assert.deepEqual(body.failures[1], {
    id: 'task-1', name: 'Instalar', stage: 'Validación', job: 'Preparar', task: 'Instalar',
    attempt: 2, finishedAt: DATE, logId: 11, messages: ['No se pudo autenticar.'],
  });
  assert.equal(body.failures[2].messages[0], 'Authorization: Basic [REDACTADO]');
  assert.equal(Object.hasOwn(body.failures[2], 'finishedAt'), false);
  assert.equal(providerCalls.some((call) => call.startsWith('test/')), false);
});

test('admite ambos nombres de éxito parcial, Timeline ausente y validaciones del build', async () => {
  assert.equal((await get('42/logs')).response.status, 200);
  assert.deepEqual((await get('57/logs')).body.failures[0].messages, ['Error tolerado']);
  const { body } = await get('43/logs');
  assert.deepEqual(body.failures, [{ id: 'build-43', name: 'Validación del build', messages: ['Autenticación inválida con PAT [REDACTADO]'] }]);
  assert.deepEqual(body.logs, [{ logId: 31, name: 'Log #31' }]);
  const text = await get('43/logs/download');
  assert.equal(text.response.status, 200);
  assert.match(text.body, /Error antes de arrancar/);
  assert.deepEqual((await get('44/logs')).body.logs, []);
  assert.equal((await get('44/logs/1')).response.status, 404);
  assert.equal((await get('44/logs/download')).response.status, 404);
});

test('valida identificadores, alcance, estado y propiedad del log', async () => {
  for (const relative of ['0/logs', '2147483648/logs', 'foo/logs', '41/logs/-1', '41/logs/2147483648', '41/logs/3.5']) {
    assert.equal((await get(relative)).response.status, 400, relative);
  }
  for (const relative of ['999/logs', '51/logs', '41/logs/21', '41/logs/14', '52/logs/1', '52/logs/download']) {
    assert.equal((await get(relative)).response.status, 404, relative);
  }
  assert.equal(providerCalls.includes('build/builds/41/logs/21'), false);
  for (const id of [48, 49, 50]) {
    for (const suffix of ['logs', 'logs/1', 'logs/download']) {
      assert.equal((await get(id + '/' + suffix)).response.status, 409);
    }
  }
});

test('la vista previa conserva el primer marcador, limita bytes y líneas y valida su hora', async () => {
  const { body } = await get('41/logs/11');
  assert.equal(body.logId, 11);
  assert.equal(body.runId, 41);
  assert.equal(body.errorAt, DATE);
  assert.equal(body.truncated, true);
  assert.match(body.text, /##\[error\] fallo café/);
  assert.match(body.text, /después 😃/);
  assert.equal(body.text.includes(PAT), false);
  assert.ok(body.text.split('\n').length <= 200);
  assert.equal(Object.hasOwn((await get('41/logs/12')).body, 'errorAt'), false);
  assert.equal(Object.hasOwn((await get('60/logs/1')).body, 'errorAt'), false);
  const trailing = (await get('42/logs/21')).body;
  assert.equal(trailing.text.split('\n').length, 200);
  assert.match(trailing.text, /^línea 75\n/);
  assert.match(trailing.text, /línea 274$/);
  assert.equal(trailing.truncated, true);
  const long = (await get('53/logs/1')).body;
  assert.ok(Buffer.byteLength(long.text) <= 128 * 1024);
  assert.equal(long.text.includes('\ufffd'), false);
  assert.match(long.text, /##\[error\]/);
  assert.equal(Object.hasOwn(long, 'errorAt'), false);
});

test('descarga todos los bloques, avisa los ausentes y redacta credenciales', async () => {
  const { response, body } = await get('41/logs/download');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="pipeline-41.txt"');
  assert.equal(Number(response.headers.get('content-length')), Buffer.byteLength(body));
  assert.match(body, /Build #41\nPipeline #7 · Suite Web/);
  assert.match(body, /Log #11.*Etapa: Validación.*Job: Preparar.*Paso: Instalar.*Intento: 2/);
  assert.match(body, /Log #13.*Checkout/);
  assert.match(body, /Checkout correcto/);
  assert.match(body, /Log #14.*Publicar.*\n\[Log no disponible\]/);
  assert.match(body, /client_secret: \[REDACTADO\]/);
  assert.doesNotMatch(body, /valor de prueba|contenido-privado-oculto/);
  assert.equal(body.includes(PAT), false);
  assert.equal(body.includes('�'), false);
  await waitUntil(async () => (await readdir(tempRoot)).length === 0);
});

test('descarga grande con lecturas acotadas y devuelve problemas del proveedor antes de ofrecer un archivo', async () => {
  const large = await get('45/logs/download');
  assert.equal(large.response.status, 200);
  assert.ok(Buffer.byteLength(large.body) > 2_000_000);
  assert.match(large.body, /último bloque\n$/);
  assert.equal(maxLargeConcurrent, 1);
  const saturated = await get('46/logs/download');
  assert.equal(saturated.response.status, 503);
  assert.equal(saturated.response.headers.get('retry-after'), '9');
  assert.equal(saturated.response.headers.has('content-disposition'), false);
  assert.doesNotMatch(saturated.body.error, /Contenido que no debe salir/);
  assert.equal((await get('46/logs/2')).response.status, 503);
  assert.equal((await get('54/logs/1')).response.status, 502);
  assert.equal((await get('55/logs/download')).response.status, 504);
  assert.equal((await get('58/logs/1')).response.status, 502);
  assert.equal((await get('59/logs')).response.status, 503);
  await waitUntil(async () => (await readdir(tempRoot)).length === 0);
});

test('una descarga cancelada aborta la lectura y elimina el temporal', async () => {
  const req = http.get(address + '47/logs/download', { headers: { Authorization: bearer(1) } });
  req.on('error', () => {});
  await waitUntil(() => providerCalls.includes('build/builds/47/logs/1'));
  assert.equal((await readdir(tempRoot)).length, 1);
  req.destroy();
  await waitUntil(async () => aborted.has(47) && (await readdir(tempRoot)).length === 0);
});

test('desconectarse durante el envío del archivo también elimina el temporal', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.get(address + '45/logs/download', { headers: { Authorization: bearer(1) } }, (response) => {
      response.once('data', () => {
        req.destroy();
        resolve(response.statusCode);
      });
      response.once('error', reject);
    });
    req.once('error', reject);
  });
  assert.equal(status, 200);
  await waitUntil(async () => (await readdir(tempRoot)).length === 0);
});

test('autoriza las tres rutas con los permisos del portal y preserva resultados y artefactos', async () => {
  for (const suffix of ['logs', 'logs/11', 'logs/download']) {
    const anonymous = await get('41/' + suffix, 0);
    assert.equal(anonymous.response.status, 401);
    assert.equal(anonymous.response.headers.get('cache-control'), 'private, no-store');
    assert.equal((await get('41/' + suffix, 3)).response.status, 403);
    const runner = await get('41/' + suffix, 2);
    assert.equal(runner.response.status, suffix === 'logs' ? 200 : 403);
    assert.equal(runner.response.headers.get('cache-control'), 'private, no-store');
  }
  const report = await get('56/results');
  assert.equal(report.response.status, 200);
  assert.deepEqual(report.body.summary, { total: 1, failed: 1, passed: 0, skipped: 0 });
  assert.equal(report.body.testResults[0].title, 'Ingreso');
  assert.deepEqual(report.body.artifacts, [{ name: 'reporte', downloadUrl: 'https://azure.fixture.invalid/reporte' }]);
  assert.deepEqual((await get('56/results', 2)).body.artifacts, []);
});
