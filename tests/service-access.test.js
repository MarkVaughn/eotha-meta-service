// Which session tokens the service takes (issuer, audience, use, key id), the login key list that lets the key be
// rotated, and the separate enforcement key.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { app, closeApp, keysDir, loginKey, newPilot } from './helpers.js';
import securityPlugin from '../src/plugins/security.js';
import { SHIP_RESUME_DOMAIN } from '../src/lib/ship-state.js';

const decodePart = (token, index) => JSON.parse(Buffer.from(token.split('.')[index], 'base64url').toString());
const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

// A token built by hand, so a claim can be left out or be wrong.
function forge(claims, { key = loginKey, header = { kid: app.jwks.keys[0].kid } } = {}) {
  const exp = Math.floor(Date.now() / 1000) + 60;
  const input = `${part({ alg: 'EdDSA', typ: 'JWT', ...header })}.${part({ iss: 'eotha.meta-service', exp, ...claims })}`;
  return `${input}.${sign(null, Buffer.from(input), key).toString('base64url')}`;
}

function newKeyDir() {
  const pair = generateKeyPairSync('ed25519');
  const dir = mkdtempSync(join(tmpdir(), 'eotha-rotated-keys-'));
  writeFileSync(join(dir, 'private.pem'), pair.privateKey.export({ format: 'pem', type: 'pkcs8' }));
  writeFileSync(join(dir, 'public.pem'), pair.publicKey.export({ format: 'pem', type: 'spki' }));
  return { dir, ...pair };
}

const servers = [];
async function buildServer(options) {
  const server = Fastify();
  servers.push(server);
  // These tokens name pilots that exist in no database: a read looks its pilot up, so this stands in for one.
  server.decorate('prisma', { player: { findUnique: async () => ({ authorityRevision: 0 }) } });
  await server.register(securityPlugin, options);
  server.get('/whoami', { onRequest: server.authenticate }, async (request) => ({ sub: request.user.sub }));
  await server.ready();
  return server;
}
const whoami = async (server, token) =>
  (await server.inject({ method: 'GET', url: '/whoami', headers: { authorization: `Bearer ${token}` } })).statusCode;

before(async () => { await app.ready(); });
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
  await closeApp();
});

describe('session token claims', () => {
  test('a login token names its use and, by default, no audience', async () => {
    const pilot = await newPilot('Use');
    const claims = decodePart(pilot.token, 1);
    assert.equal(claims.token_use, 'session');
    assert.equal(claims.iss, 'eotha.meta-service');
    assert.equal(claims.aud, undefined);
    assert.equal(decodePart(pilot.token, 0).kid, app.jwks.keys[0].kid);
  });

  test('issuer, audience, use and key id are checked', async () => {
    const server = await buildServer({ keysDir });
    const sub = 'pilot-claims';
    assert.equal(await whoami(server, forge({ sub, token_use: 'session' })), 200);
    // Signed before `token_use` existed.
    assert.equal(await whoami(server, forge({ sub })), 200);
    assert.equal(await whoami(server, forge({ sub, aud: 'eotha.meta-service' })), 200);
    assert.equal(await whoami(server, forge({ sub, aud: ['eotha.meta-service', 'eotha.rtse'] })), 200);
    assert.equal(await whoami(server, forge({ sub, aud: 'eotha.rtse' })), 401);
    assert.equal(await whoami(server, forge({ sub, token_use: 'voucher' })), 401);
    assert.equal(await whoami(server, forge({ sub, iss: 'someone-else' })), 401);
    assert.equal(await whoami(server, forge({ sub, iss: undefined })), 401);
    assert.equal(await whoami(server, forge({ sub, exp: undefined })), 401);
    assert.equal(await whoami(server, forge({ sub }, { header: { kid: 'unlisted' } })), 401);
    assert.equal(await whoami(server, forge({ sub }, { header: {} })), 401);
  });

  test('with the audience on, a token names this service and the engine', async () => {
    const server = await buildServer({ keysDir, audience: true });
    const token = server.signSession({ sub: 'pilot-aud' });
    assert.deepEqual(decodePart(token, 1).aud, ['eotha.meta-service', 'eotha.rtse']);
    assert.equal(await whoami(server, token), 200);
    const reissued = server.signWithExpiry({ sub: 'pilot-aud', exp: Math.floor(Date.now() / 1000) + 60 });
    assert.deepEqual(decodePart(reissued, 1).aud, ['eotha.meta-service', 'eotha.rtse']);
  });
});

describe('login key list', () => {
  test('a listed key is published and accepted, so the signing key can change under live tokens', async () => {
    const old = await buildServer({ keysDir });
    const oldToken = old.signSession({ sub: 'pilot-rotation' });
    const next = newKeyDir();

    const rotated = await buildServer({ keysDir: next.dir, publicKeyFiles: [join(keysDir, 'public.pem')] });
    const [signing, previous] = rotated.jwks.keys;
    assert.equal(rotated.jwks.keys.length, 2);
    assert.equal(previous.kid, old.jwks.keys[0].kid);
    assert.notEqual(signing.kid, previous.kid);

    const newToken = rotated.signSession({ sub: 'pilot-rotation' });
    assert.equal(decodePart(newToken, 0).kid, signing.kid);
    assert.equal(await whoami(rotated, newToken), 200);
    assert.equal(await whoami(rotated, oldToken), 200);

    // Once the old key is dropped from the list, so are its tokens.
    const dropped = await buildServer({ keysDir: next.dir, publicKeyFiles: [] });
    assert.equal(await whoami(dropped, oldToken), 401);
  });

  test('a token may not name one listed key and be signed by another', async () => {
    const next = newKeyDir();
    const server = await buildServer({ keysDir, publicKeyFiles: [join(next.dir, 'public.pem')] });
    const [signing, listed] = server.jwks.keys;
    assert.equal(await whoami(server, forge({ sub: 'p' }, { key: next.privateKey, header: { kid: listed.kid } })), 200);
    assert.equal(await whoami(server, forge({ sub: 'p' }, { key: next.privateKey, header: { kid: signing.kid } })), 401);
  });

  test('startup fails on a listed file that is not an Ed25519 public key', async () => {
    for (const file of [join(keysDir, 'private.pem'), join(keysDir, 'missing.pem')]) {
      const server = Fastify();
      server.register(securityPlugin, { keysDir, publicKeyFiles: [file] });
      await assert.rejects(server.ready(), /Key file/);
    }
  });
});

describe('enforcement key', () => {
  const row = { latitude: 1, longitude: 2, headingDeg: 3, stateOrder: 1n, dockedStationId: null, jumpReturnsAtMs: [] };
  const ids = { pilotId: 'pilot', issuerKeyId: 'key' };
  const signedBy = ({ resumeState, resumeSignature }, key) =>
    verify(null, Buffer.concat([SHIP_RESUME_DOMAIN, resumeState]), key, resumeSignature);

  test('the login key signs ship resume state unless another key is configured', async () => {
    const server = await buildServer({ keysDir });
    assert.equal(signedBy(server.signShipResume(row, ids), createPublicKey(loginKey)), true);

    const other = newKeyDir();
    const separate = await buildServer({ keysDir, enforcementKeyFile: join(other.dir, 'private.pem') });
    const resume = separate.signShipResume(row, ids);
    assert.equal(signedBy(resume, other.publicKey), true);
    assert.equal(signedBy(resume, createPublicKey(loginKey)), false);
  });
});
