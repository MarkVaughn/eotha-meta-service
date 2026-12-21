// The answers of the routes that exist only in development (email registration, linking an email to a guest, dev login),
// proved against the schemas the OpenAPI document declares for them. The app under test does not route them, so this file
// serves them from a server of its own, built as the app is (the OpenAPI plugin first), over the same database and keys.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import { PASSWORD, app, attestationDouble, attestationHeaders, closeApp, json, keysDir, track } from './helpers.js';
import { expectConforms } from './schema-conformance.js';
import { swaggerOptions } from '../src/config/openapi.js';
import { addSharedSchemas } from '../src/schemas/index.js';
import prismaPlugin from '../src/plugins/prisma.js';
import securityPlugin from '../src/plugins/security.js';
import attestationPlugin from '../src/plugins/attestation.js';
import identityPlugin from '../src/plugins/identity.js';
import authRoutes from '../src/routes/auth/index.js';

let server;
before(async () => {
  await app.ready();
  server = Fastify();
  await server.register(swagger, swaggerOptions);
  addSharedSchemas(server);
  await server.register(prismaPlugin);
  await server.register(securityPlugin, { keysDir });
  await server.register(attestationPlugin);
  await server.register(identityPlugin);
  await server.register(authRoutes, { prefix: '/auth', unverifiedEmail: true, devLogin: true });
  await server.ready();
  server.attestation.register(attestationDouble);
});
after(async () => {
  await server.close();
  await closeApp();
});

const uniqueSuffix = () => randomBytes(5).toString('hex');
const post = (url, payload, headers = attestationHeaders) => server.inject({ method: 'POST', url, headers, payload });
const registration = (suffix = uniqueSuffix()) => ({
  email: `dev-answer-${suffix}@example.test`, password: PASSWORD, callsign: `DevAnswer-${suffix}`, latitude: 37.7749, longitude: -122.4194,
  h3Index: '8828308281fffff', deviceId: 'login-test-device-id'
});
const newGuest = async () => {
  const res = await app.inject({ method: 'POST', url: '/auth/guest', headers: attestationHeaders, payload: { deviceId: randomUUID() } });
  assert.equal(res.statusCode, 200, res.body);
  const session = json(res);
  track(session.player.id);
  return session;
};
const linkAs = (session, payload) => server.inject({
  method: 'POST', url: '/auth/link/email', headers: { authorization: `Bearer ${session.token}` }, payload
});

describe('POST /auth/register answers', () => {
  test('the new account, a taken callsign or email, a failed validation', async () => {
    const payload = registration();
    const created = await post('/auth/register', payload);
    assert.equal(created.statusCode, 201, created.body);
    const body = await expectConforms(created, 'POST', '/auth/register', { server });
    track(body.id);
    assert.equal(body.callsign, payload.callsign);

    const taken = await post('/auth/register', payload);
    assert.equal(taken.statusCode, 400, taken.body);
    assert.equal((await expectConforms(taken, 'POST', '/auth/register', { server })).error, 'Callsign or Email already exists.');

    const invalid = await post('/auth/register', { email: 'not-an-email' });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal((await expectConforms(invalid, 'POST', '/auth/register', { server })).code, 'FST_ERR_VALIDATION');

    const unattested = await post('/auth/register', registration(), {});
    assert.equal(unattested.statusCode, 403, unattested.body);
    await expectConforms(unattested, 'POST', '/auth/register', { server });
  });
});

describe('POST /auth/link/email answers', () => {
  test('the linked account, an email already taken, a guest already linked, no token', async () => {
    const guest = await newGuest();
    const suffix = uniqueSuffix();
    const linked = await linkAs(guest, { email: `link-answer-${suffix}@example.test`, password: PASSWORD });
    assert.equal(linked.statusCode, 200, linked.body);
    const body = await expectConforms(linked, 'POST', '/auth/link/email', { server });
    assert.equal(body.player.anonymous, false);

    const again = await linkAs(guest, { email: `link-answer-again-${suffix}@example.test`, password: PASSWORD });
    assert.equal(again.statusCode, 409, again.body);
    assert.equal((await expectConforms(again, 'POST', '/auth/link/email', { server })).error, 'already_linked');

    const other = await newGuest();
    const taken = await linkAs(other, { email: `link-answer-${suffix}@example.test`, password: PASSWORD });
    assert.equal(taken.statusCode, 409, taken.body);
    assert.equal((await expectConforms(taken, 'POST', '/auth/link/email', { server })).error, 'email_or_callsign_taken');

    const anonymous = await post('/auth/link/email', { email: `link-answer-none-${suffix}@example.test`, password: PASSWORD }, {});
    assert.equal(anonymous.statusCode, 401, anonymous.body);
    await expectConforms(anonymous, 'POST', '/auth/link/email', { server });
  });
});

describe('GET /auth/dev-login answers', () => {
  test('a dev pilot\'s session, and a failed validation', async () => {
    const callsign = `DevAnswerPilot-${uniqueSuffix()}`;
    const res = await server.inject({ method: 'GET', url: `/auth/dev-login?callsign=${callsign}` });
    assert.equal(res.statusCode, 200, res.body);
    const body = await expectConforms(res, 'GET', '/auth/dev-login', { server });
    track(body.player.id);
    assert.equal(body.player.callsign, callsign);
    assert.equal(body.player.dev, true);

    const invalid = await server.inject({ method: 'GET', url: '/auth/dev-login?latitude=north' });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal((await expectConforms(invalid, 'GET', '/auth/dev-login', { server })).code, 'FST_ERR_VALIDATION');
  });
});
