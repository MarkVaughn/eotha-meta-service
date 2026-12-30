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
  await server.register(rateLimitPlugin, { addressLimit: 3, pilotLimit: 2, signInLimits: { 'POST /auth/guest': 1 }, ...options });
  // These tokens name pilots that exist in no database: a read looks its pilot up, so this stands in for one.
  server.decorate('prisma', { player: { findUnique: async () => ({ authorityRevision: 0 }) } });
  await server.register(securityPlugin, { keysDir });
  const ok = async () => ({ ok: true });
  for (const url of ['/health', '/ready', '/internal/v1/rtse/ping', '/open']) server.get(url, ok);
  server.post('/auth/guest', ok);
  server.post('/auth/player/reset', ok);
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

  test('pilots with a valid token do not use up the limit of the address they share', async () => {
    const server = await limitedServer();
    for (const sub of ['pilot-a', 'pilot-b']) {
      const headers = { 'x-eotha-token': server.jwt.sign({ sub }) };
      assert.deepEqual(await statuses(server, 2, { url: '/game/ping', headers }), [200, 200]);
    }
    assert.deepEqual(await statuses(server, 4, { url: '/open' }), [200, 200, 200, 429]);
  });

  test('a valid token counts against the pilot on a route that does not require one', async () => {
    const server = await limitedServer();
    const headers = { authorization: `Bearer ${server.jwt.sign({ sub: 'pilot-a' })}` };
    assert.deepEqual(await statuses(server, 3, { url: '/open', headers }), [200, 200, 429]);
  });

  test('disabled, nothing is limited', async () => {
    const server = await limitedServer({ enabled: false });
    assert.deepEqual(await statuses(server, 6, { method: 'POST', url: '/auth/guest' }), Array(6).fill(200));
  });

  test('a player reset is limited for each pilot, apart from its other requests', async () => {
    const server = await limitedServer();
    const reset = (sub) => ({
      method: 'POST', url: '/auth/player/reset', headers: { authorization: `Bearer ${server.jwt.sign({ sub })}` }
    });
    assert.deepEqual(await statuses(server, 6, reset('pilot-a')), [200, 200, 200, 200, 200, 429]);
    assert.equal((await server.inject(reset('pilot-b'))).statusCode, 200);
    const ping = { url: '/game/ping', headers: reset('pilot-a').headers };
    assert.equal((await server.inject(ping)).statusCode, 200);
  });

  test('the demo gateway stays the tighter limit on guest sign-in', () => {
    // eotha-kube demo/Caddyfile allows 20 a minute, and its smoke test expects to hit that one.
    assert.ok(SIGN_IN_LIMITS['POST /auth/guest'] > 20);
  });
});

describe('login delay', () => {
  const home = '203.0.113.1';

  test('free attempts, then a wait that doubles up to a cap; success and time forget it', () => {
    let time = 0;
    const throttle = loginThrottle({ now: () => time });
    const attempt = (account = 'a@example.test') => throttle.attempt(account, home);
    for (let i = 0; i < LOGIN_FREE_ATTEMPTS; i++) assert.equal(attempt(), 0);
    assert.equal(attempt('A@Example.test'), 1);
    assert.equal(attempt('b@example.test'), 0);
    time += 1000;
    assert.equal(attempt(), 0);
    assert.equal(attempt(), 2);
    for (let i = 0; i < 10; i++) {
      time += LOGIN_MAX_DELAY_MS;
      assert.equal(attempt(), 0);
    }
    assert.equal(attempt(), LOGIN_MAX_DELAY_MS / 1000);
    throttle.succeed('a@example.test', home);
    assert.equal(attempt(), 0);

    for (let i = 1; i < LOGIN_FREE_ATTEMPTS; i++) attempt();
    time += LOGIN_FORGET_AFTER_MS;
    assert.equal(attempt(), 0);
    assert.equal(attempt(), 0);
  });

  test('an address guessing at an account does not delay its owner elsewhere', () => {
    const throttle = loginThrottle({ now: () => 0 });
    for (let i = 0; i < LOGIN_FREE_ATTEMPTS; i++) throttle.attempt('a@example.test', '2001:db8:1:1::1');
    assert.equal(throttle.attempt('a@example.test', '2001:db8:1:1::2'), 1);
    assert.equal(throttle.attempt('a@example.test', home), 0);
  });

  test('an account takes a limited number of attempts from all addresses, until the window ends', () => {
    let time = 0;
    const throttle = loginThrottle({ now: () => time });
    for (let i = 0; i < 100; i++) assert.equal(throttle.attempt('a@example.test', `198.51.100.${i}`), 0);
    assert.equal(throttle.attempt('a@example.test', home), 15 * 60);
    assert.equal(throttle.attempt('b@example.test', home), 0);
    time += 15 * 60_000;
    assert.equal(throttle.attempt('a@example.test', home), 0);
  });

  test('the number of entries tracked is bounded', () => {
    const throttle = loginThrottle({ maxTracked: 3 });
    for (let i = 0; i < 10; i++) throttle.attempt(`${i}@example.test`, home);
    assert.equal(throttle.size(), 6);
  });

  test('POST /auth/login delays an address after repeated failures on an account', async () => {
    const server = Fastify({ trustProxy: TRUSTED });
    servers.push(server);
    await server.register(rateLimitPlugin, { now: () => 0 });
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
    for (let i = 0; i < LOGIN_FREE_ATTEMPTS; i++) assert.equal((await login(home)).statusCode, 401);
    const delayed = await login(home);
    assert.equal(delayed.statusCode, 429, delayed.body);
    assert.equal(json(delayed).code, 'login_delayed');
    assert.equal(delayed.headers['retry-after'], '1');
    assert.equal((await login('203.0.113.99')).statusCode, 401);
  });
});
