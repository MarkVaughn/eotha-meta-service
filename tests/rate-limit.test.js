import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { attestationDouble, attestationHeaders, closeApp, json, keysDir, PASSWORD } from './helpers.js';
import { LOGIN_FREE_ATTEMPTS, LOGIN_MAX_DELAY_MS, LOGIN_FORGET_AFTER_MS, SIGN_IN_LIMITS } from '../src/config/rate-limit.js';
import { loginThrottle } from '../src/lib/login-throttle.js';
import rateLimitPlugin from '../src/plugins/rate-limit.js';
import prismaPlugin from '../src/plugins/prisma.js';
import securityPlugin from '../src/plugins/security.js';
import attestationPlugin from '../src/plugins/attestation.js';
import identityPlugin from '../src/plugins/identity.js';
import authRoutes from '../src/routes/auth/index.js';

const TRUSTED = 'loopback,linklocal,uniquelocal';
const servers = [];
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
  await closeApp();
});

// Small limits, and one stand-in route of each kind.
async function limitedServer(options = {}) {
  const server = Fastify({ trustProxy: TRUSTED });
  servers.push(server);
  await server.register(rateLimitPlugin, { enabled: true, addressLimit: 3, pilotLimit: 2, signInLimits: { 'POST /auth/guest': 1 }, ...options });
  await server.register(securityPlugin, { keysDir });
  const ok = async () => ({ ok: true });
  for (const url of ['/health', '/ready', '/internal/v1/rtse/ping', '/open']) server.get(url, ok);
  server.post('/auth/guest', ok);
  server.get('/game/ping', { onRequest: server.authenticate }, ok);
  await server.ready();
  return server;
}

const from = (ip) => ({ 'x-forwarded-for': ip });
const statuses = async (server, count, options) => {
  const seen = [];
  for (let i = 0; i < count; i++) seen.push((await server.inject(options)).statusCode);
  return seen;
};

describe('request limits', () => {
  test('one address is limited, with Retry-After, and another address is not', async () => {
    const server = await limitedServer();
    assert.deepEqual(await statuses(server, 3, { url: '/open', headers: from('203.0.113.1') }), [200, 200, 200]);
    const refused = await server.inject({ url: '/open', headers: from('203.0.113.1') });
    assert.equal(refused.statusCode, 429);
    assert.equal(json(refused).code, 'rate_limited');
    assert.ok(Number(refused.headers['retry-after']) >= 1);
    assert.equal((await server.inject({ url: '/open', headers: from('203.0.113.2') })).statusCode, 200);
  });

  test('X-Forwarded-For is ignored from a peer that is not a trusted proxy', async () => {
    const server = await limitedServer();
    const seen = [];
    for (let i = 1; i <= 4; i++) {
      seen.push((await server.inject({ url: '/open', remoteAddress: '198.51.100.9', headers: from(`203.0.113.${i}`) })).statusCode);
    }
    assert.deepEqual(seen, [200, 200, 200, 429]);
  });

  test('a sign-in route has its own tighter limit', async () => {
    const server = await limitedServer();
    assert.deepEqual(await statuses(server, 2, { method: 'POST', url: '/auth/guest' }), [200, 429]);
    assert.equal((await server.inject({ url: '/open' })).statusCode, 200);
  });

  test('health probes and the engine routes are never limited', async () => {
    const server = await limitedServer();
    for (const url of ['/health', '/ready', '/internal/v1/rtse/ping']) {
      assert.deepEqual(await statuses(server, 6, { url }), Array(6).fill(200), url);
    }
  });

  test('requests with a bad token still count against the address', async () => {
    const server = await limitedServer();
    assert.deepEqual(await statuses(server, 4, { url: '/game/ping', headers: { authorization: 'Bearer nonsense' } }), [401, 401, 401, 429]);
  });

  test('a pilot is limited across addresses, and another pilot is not', async () => {
    const server = await limitedServer();
    const headers = (sub, ip) => ({ ...from(ip), authorization: `Bearer ${server.jwt.sign({ sub })}` });
    const seen = [];
    for (let i = 1; i <= 3; i++) seen.push((await server.inject({ url: '/game/ping', headers: headers('pilot-a', `203.0.113.${i}`) })).statusCode);
    assert.deepEqual(seen, [200, 200, 429]);
    assert.equal((await server.inject({ url: '/game/ping', headers: headers('pilot-b', '203.0.113.1') })).statusCode, 200);
    // The refused request took no in-flight slot.
    assert.equal(server.pilotRequests.count('pilot-a'), 0);
  });

  test('disabled, nothing is limited', async () => {
    const server = await limitedServer({ enabled: false });
    assert.deepEqual(await statuses(server, 6, { method: 'POST', url: '/auth/guest' }), Array(6).fill(200));
  });

  test('the demo gateway stays the tighter limit on guest sign-in', () => {
    // eotha-kube demo/Caddyfile allows 20 a minute, and its smoke test expects to hit that one.
    assert.ok(SIGN_IN_LIMITS['POST /auth/guest'] > 20);
  });
});

describe('login delay', () => {
  test('free attempts, then a wait that doubles up to a cap; success and time forget it', () => {
    let time = 0;
    const throttle = loginThrottle({ now: () => time });
    for (let i = 0; i < LOGIN_FREE_ATTEMPTS; i++) assert.equal(throttle.attempt('a@example.test'), 0);
    assert.equal(throttle.attempt('A@Example.test'), 1);
    assert.equal(throttle.attempt('b@example.test'), 0);
    time += 1000;
    assert.equal(throttle.attempt('a@example.test'), 0);
    assert.equal(throttle.attempt('a@example.test'), 2);
    for (let i = 0; i < 10; i++) {
      time += LOGIN_MAX_DELAY_MS;
      assert.equal(throttle.attempt('a@example.test'), 0);
    }
    assert.equal(throttle.attempt('a@example.test'), LOGIN_MAX_DELAY_MS / 1000);
    throttle.succeed('a@example.test');
    assert.equal(throttle.attempt('a@example.test'), 0);

    for (let i = 1; i < LOGIN_FREE_ATTEMPTS; i++) throttle.attempt('a@example.test');
    time += LOGIN_FORGET_AFTER_MS;
    assert.equal(throttle.attempt('a@example.test'), 0);
    assert.equal(throttle.attempt('a@example.test'), 0);
  });

  test('the number of accounts tracked is bounded', () => {
    const throttle = loginThrottle({ maxAccounts: 3 });
    for (let i = 0; i < 10; i++) throttle.attempt(`${i}@example.test`);
    assert.equal(throttle.size(), 3);
  });

  test('POST /auth/login delays an account after repeated failures, from any address', async () => {
    const server = Fastify({ trustProxy: TRUSTED });
    servers.push(server);
    await server.register(rateLimitPlugin, { enabled: true, now: () => 0 });
    await server.register(prismaPlugin);
    await server.register(securityPlugin, { keysDir });
    await server.register(attestationPlugin, { verifiers: [attestationDouble] });
    await server.register(identityPlugin);
    await server.register(authRoutes, { prefix: '/auth' });
    await server.ready();
    const email = `${randomUUID()}@example.test`;
    const login = (ip) => server.inject({
      method: 'POST', url: '/auth/login', headers: { ...attestationHeaders, ...from(ip) },
      payload: { email, password: PASSWORD, deviceId: randomUUID() }
    });
    for (let i = 1; i <= LOGIN_FREE_ATTEMPTS; i++) assert.equal((await login(`203.0.113.${i}`)).statusCode, 401);
    const delayed = await login('203.0.113.99');
    assert.equal(delayed.statusCode, 429, delayed.body);
    assert.equal(json(delayed).code, 'login_delayed');
    assert.equal(delayed.headers['retry-after'], '1');
  });
});
