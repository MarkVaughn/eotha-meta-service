// DeviceCheck: the call to Apple (a fetch double) and the verifier's single use of a token. No database.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jwtVerify } from 'jose';
import { createDeviceCheckValidator, createDeviceCheckVerifier, readDeviceCheckKey } from '../src/lib/attestation/device-check.js';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pem = privateKey.export({ format: 'pem', type: 'pkcs8' });

function apple(status = 200) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
    return { status };
  };
  return { fetch, calls };
}

const validator = (options) => createDeviceCheckValidator({ teamId: 'ABCDE12345', keyId: 'KEY1234567', privateKey: pem, ...options });

describe('DeviceCheck', () => {
  test('asks Apple about the token with a provider token of the team', async () => {
    const { fetch, calls } = apple();
    let time = 1_800_000_000_000;
    const validate = await validator({ fetch, now: () => time });
    assert.equal(await validate('device-token'), true);
    const [call] = calls;
    assert.equal(call.url, 'https://api.devicecheck.apple.com/v1/validate_device_token');
    assert.equal(call.body.device_token, 'device-token');
    assert.equal(call.body.timestamp, time);
    assert.ok(call.body.transaction_id);
    const { payload, protectedHeader } = await jwtVerify(call.authorization.replace('Bearer ', ''), publicKey);
    assert.equal(payload.iss, 'ABCDE12345');
    assert.equal(protectedHeader.kid, 'KEY1234567');
    assert.equal(protectedHeader.alg, 'ES256');

    time += 29 * 60 * 1000;
    await validate('device-token');
    assert.equal(calls[1].authorization, call.authorization);
    time += 2 * 60 * 1000;
    await validate('device-token');
    assert.notEqual(calls[2].authorization, call.authorization);
  });

  test('uses the development host, refuses a bad token and fails on any other answer', async () => {
    const development = apple();
    await (await validator({ fetch: development.fetch, environment: 'development' }))('t');
    assert.match(development.calls[0].url, /^https:\/\/api\.development\.devicecheck\.apple\.com\//);
    assert.equal(await (await validator({ fetch: apple(400).fetch }))('t'), false);
    await assert.rejects((await validator({ fetch: apple(401).fetch }))('t'), /answered 401/);
  });

  test('accepts a token once', async () => {
    const seen = new Set();
    const challenges = { claim: async (token) => !seen.has(token) && Boolean(seen.add(token)) };
    const verifier = createDeviceCheckVerifier({ validate: async (token) => token !== 'bad', challenges });
    assert.deepEqual(await verifier.verify({ token: 'good' }), { ok: true });
    assert.equal((await verifier.verify({ token: 'good' })).ok, false);
    assert.equal((await verifier.verify({ token: 'bad' })).ok, false);
    assert.equal(seen.has('bad'), false);
  });

  test('refuses an unusable key file without quoting it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eotha-device-check-'));
    assert.throws(() => readDeviceCheckKey(join(dir, 'missing.p8')), /could not be read/);
    writeFileSync(join(dir, 'text.p8'), 'not-a-key-secret');
    assert.throws(() => readDeviceCheckKey(join(dir, 'text.p8')), (err) => !err.message.includes('not-a-key'));
  });
});
