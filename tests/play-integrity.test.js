// The Google side of the Play Integrity verifier: the service-account token grant, decodeIntegrityToken, and the
// verifier the attestation plugin registers from its configuration. Google is a fetch double; no database.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { jwtVerify } from 'jose';
import { createPlayIntegrityDecoder, readServiceAccount } from '../src/lib/attestation/google-decode.js';
import attestationPlugin from '../src/plugins/attestation.js';

const packageName = 'test.eotha.game';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const account = {
  client_email: 'verifier@test.iam.gserviceaccount.com',
  private_key: privateKey.export({ format: 'pem', type: 'pkcs8' })
};
const dir = mkdtempSync(join(tmpdir(), 'eotha-play-integrity-'));
const keyFile = (name, content) => {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
};

const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });

// Stands in for both Google endpoints and records what each was asked.
function google({ payload = {}, decodeStatus = 200 } = {}) {
  const calls = { grants: [], decodes: [] };
  const fetch = async (url, init) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      calls.grants.push(init.body);
      return reply(200, { access_token: `access-${calls.grants.length}`, expires_in: 3600 });
    }
    calls.decodes.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
    return reply(decodeStatus, { tokenPayloadExternal: payload });
  };
  return { fetch, calls };
}

describe('Play Integrity decoder', () => {
  test('asks for a token as the service account and decodes with it', async () => {
    const { fetch, calls } = google({ payload: { appIntegrity: {} } });
    const decode = await createPlayIntegrityDecoder({ packageName, account, fetch });

    assert.deepEqual(await decode('opaque'), { appIntegrity: {} });

    assert.deepEqual(calls.decodes, [{
      url: `https://playintegrity.googleapis.com/v1/${packageName}:decodeIntegrityToken`,
      authorization: 'Bearer access-1',
      body: { integrityToken: 'opaque' }
    }]);
    const [grant] = calls.grants;
    assert.equal(grant.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    const { payload } = await jwtVerify(grant.get('assertion'), publicKey, {
      issuer: account.client_email, audience: 'https://oauth2.googleapis.com/token'
    });
    assert.equal(payload.scope, 'https://www.googleapis.com/auth/playintegrity');
  });

  test('keeps the access token until shortly before it expires', async () => {
    let time = 1_800_000_000_000;
    const { fetch, calls } = google();
    const decode = await createPlayIntegrityDecoder({ packageName, account, fetch, now: () => time });

    await decode('a');
    time += 58 * 60 * 1000;
    await decode('b');
    assert.equal(calls.grants.length, 1);

    time += 2 * 60 * 1000;
    await decode('c');
    assert.equal(calls.grants.length, 2);
    assert.equal(calls.decodes.at(-1).authorization, 'Bearer access-2');
  });

  test('fails when Google does not answer 200', async () => {
    const { fetch } = google({ decodeStatus: 403 });
    const decode = await createPlayIntegrityDecoder({ packageName, account, fetch });
    await assert.rejects(decode('opaque'), /decodeIntegrityToken answered 403/);
  });

  test('refuses an unusable key file without quoting it', () => {
    assert.throws(() => readServiceAccount(join(dir, 'missing.json')), /could not be read/);
    assert.throws(() => readServiceAccount(keyFile('text.json', 'not-json-secret')), (err) => !err.message.includes('secret'));
    assert.throws(() => readServiceAccount(keyFile('empty.json', '{}')), /no client_email and private_key/);
  });
});

describe('Play Integrity configuration', () => {
  test('registers a verifier that applies even where unattested sign-in is allowed', async () => {
    const deviceId = 'device-id-for-the-config-test';
    const { fetch } = google({
      payload: {
        requestDetails: {
          requestPackageName: packageName,
          nonce: 'a-server-challenge',
          timestampMillis: String(Date.now())
        },
        appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED' },
        deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] }
      }
    });
    const server = Fastify();
    await server.register(attestationPlugin, {
      development: false,
      allowUnattested: { guest: true },
      // Stands in for the database store: the challenge was issued to deviceId.
      challenges: { consume: async (challenge, id) => challenge === 'a-server-challenge' && id === deviceId },
      playIntegrity: { packageName, credentialsFile: keyFile('key.json', JSON.stringify(account)), fetch }
    });
    server.post('/guarded', { preHandler: server.requireAttestation('guest') }, async () => ({ ok: true }));
    await server.ready();
    const attempt = (headers, id = deviceId) => server.inject({ method: 'POST', url: '/guarded', headers, payload: { deviceId: id } });
    const attested = { 'x-attestation-platform': 'play-integrity', 'x-attestation-token': 'opaque' };

    assert.equal((await attempt(attested)).statusCode, 200);
    assert.equal((await attempt(attested, 'another-device-id-entirely')).statusCode, 403);
    assert.equal((await attempt({})).statusCode, 403);
    await server.close();
  });
});
