import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { loggerOptions } from '../src/config/logger.js';
import { corsOrigin } from '../src/lib/cors-origins.js';
import { errorHandler } from '../src/lib/error-handler.js';

// Which of `origins` a server with this CORS setup lets read its answers.
async function allowed(config, origins) {
  const server = Fastify();
  await server.register(cors, { origin: corsOrigin(config) });
  server.get('/', async () => 'ok');
  const out = [];
  for (const origin of origins) {
    const res = await server.inject({ url: '/', headers: { origin } });
    // A refused origin still gets its answer: only the browser's permission to read it is withheld.
    assert.equal(res.statusCode, 200);
    if (res.headers['access-control-allow-origin']) out.push(origin);
  }
  await server.close();
  return out;
}

describe('CORS', () => {
  const local = ['http://localhost:5173', 'http://127.0.0.1:4173', 'http://[::1]:5173', 'https://localhost'];
  const foreign = ['https://evil.example', 'http://localhost.evil.example', 'http://evillocalhost:5173', 'null'];
  const demo = 'https://demo.eotha.com';

  test('by default production allows pages on this machine and the public origin, nothing else', async () => {
    const config = { nodeEnv: 'production', publicBaseUrl: `${demo}/api` };
    assert.deepEqual(await allowed(config, [...local, demo, ...foreign]), [...local, demo]);
  });

  test('by default development allows any origin, so a dev client on another device works', async () => {
    const server = Fastify();
    await server.register(cors, { origin: corsOrigin({ nodeEnv: 'development' }) });
    server.get('/', async () => 'ok');
    const res = await server.inject({ url: '/', headers: { origin: 'http://192.168.1.20:5173' } });
    assert.equal(res.headers['access-control-allow-origin'], '*');
    await server.close();
  });

  test('CORS_ORIGINS replaces the default', async () => {
    const config = { nodeEnv: 'production', corsOrigins: 'https://play.eotha.com/, capacitor://localhost' };
    const listed = ['https://play.eotha.com', 'capacitor://localhost'];
    assert.deepEqual(await allowed(config, [...listed, ...local, ...foreign]), listed);
  });

  const loadEnv = (extra) => spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./src/config/env.js')"], {
    cwd: new URL('..', import.meta.url), env: { ...process.env, ...extra }, encoding: 'utf8'
  });

  test('CORS_ORIGINS refuses *', () => {
    for (const value of ['*', 'https://play.eotha.com, *']) {
      assert.notEqual(loadEnv({ CORS_ORIGINS: value }).status, 0, value);
    }
  });

  test('TRUST_PROXY takes only addresses, CIDR ranges and named ranges', () => {
    assert.equal(loadEnv({ TRUST_PROXY: 'loopback, 10.0.0.1,10.0.0.0/8,::1,fd00::/8' }).status, 0);
    for (const value of ['true', 'false', '1', 'loopback,proxy.internal']) {
      assert.notEqual(loadEnv({ TRUST_PROXY: value }).status, 0, value);
    }
  });
});

describe('errors', () => {
  async function serverThatThrows() {
    const server = Fastify();
    server.setErrorHandler(errorHandler);
    server.get('/boom', async () => { throw new Error('relation "Player" does not exist'); });
    server.get('/unavailable', async () => { throw Object.assign(new Error('secret detail'), { statusCode: 503 }); });
    server.post('/body', { schema: { body: { type: 'object', required: ['name'] } } }, async () => 'ok');
    await server.ready();
    return server;
  }

  test('a server error is answered with a fixed body that leaks nothing', async () => {
    const server = await serverThatThrows();
    for (const [url, status] of [['/boom', 500], ['/unavailable', 503]]) {
      const res = await server.inject({ url });
      assert.equal(res.statusCode, status);
      assert.equal(JSON.parse(res.body).code, 'internal_error');
      assert.doesNotMatch(res.body, /Player|secret/);
    }
    await server.close();
  });

  test('a client error keeps the answer Fastify gives it', async () => {
    const server = await serverThatThrows();
    const res = await server.inject({ method: 'POST', url: '/body', payload: {} });
    assert.equal(res.statusCode, 400);
    const body = JSON.parse(res.body);
    assert.equal(body.code, 'FST_ERR_VALIDATION');
    assert.match(body.message, /name/);
    await server.close();
  });
});

describe('logging', () => {
  test('only development pretty-prints', () => {
    assert.equal(loggerOptions('development').transport.target, 'pino-pretty');
    assert.equal(loggerOptions('production').transport, undefined);
    assert.equal(loggerOptions('test').transport, undefined);
  });
});

// A server that stops on signals, in a process of its own. `/slow` answers after SLOW_MS.
const script = `
  const { default: Fastify } = await import('fastify');
  const { stopOnSignals } = await import('./src/lib/shutdown.js');
  const server = Fastify();
  server.get('/slow', async () => {
    console.log('STARTED');
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.SLOW_MS)));
    return { done: true };
  });
  server.addHook('onClose', async () => console.log('CLOSED'));
  stopOnSignals(server, { timeoutMs: Number(process.env.TIMEOUT_MS) });
  console.log('URL ' + await server.listen({ port: 0, host: '127.0.0.1' }));
`;

// Starts that server, sends SIGTERM while a request is in flight, and reports how both ended.
async function terminateMidRequest({ slowMs, timeoutMs }) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, SLOW_MS: String(slowMs), TIMEOUT_MS: String(timeoutMs) },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  const seen = async (pattern) => {
    while (!pattern.test(output)) {
      assert.equal(child.exitCode, null, `the server exited early:\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return output.match(pattern);
  };
  const exited = new Promise((resolve) => child.on('exit', resolve));
  try {
    const [, url] = await seen(/URL (\S+)/);
    const request = fetch(`${url}/slow`).then((res) => res.json(), () => 'cut off');
    await seen(/STARTED/);
    child.kill('SIGTERM');
    return { response: await request, code: await exited, output };
  } finally {
    child.kill('SIGKILL');
  }
}

describe('shutdown', { timeout: 30_000 }, () => {
  test('SIGTERM answers the request in flight, runs the close hooks and exits 0', async () => {
    const result = await terminateMidRequest({ slowMs: 300, timeoutMs: 10_000 });
    assert.deepEqual(result.response, { done: true });
    assert.equal(result.code, 0);
    assert.match(result.output, /CLOSED/);
  });

  test('a request that outlasts the timeout is cut off and the process exits 1', async () => {
    const result = await terminateMidRequest({ slowMs: 60_000, timeoutMs: 200 });
    assert.equal(result.response, 'cut off');
    assert.equal(result.code, 1);
  });
});
