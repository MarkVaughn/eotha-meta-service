// Challenges, App Attest key registration and sign-in with an assertion, over HTTP against the database. The device is a
// fake one whose root the registered verifier trusts.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { app, closeApp, json, track } from './helpers.js';
import { expectConforms } from './schema-conformance.js';
import { createAppAttestVerifier } from '../src/lib/attestation/app-attest.js';
import { CHALLENGE_TTL_MS, createChallengeStore } from '../src/lib/attestation/challenges.js';
import { fakeIphone } from './fake-iphone.js';

const appId = 'ABCDE12345.com.eotha.test';
const iphone = fakeIphone({ appId });

before(async () => {
  await app.ready();
  app.attestation.register(createAppAttestVerifier({
    appId, roots: [iphone.root], prisma: app.prisma, challenges: app.attestation.challenges
  }));
});
after(closeApp);

const post = (url, payload, headers = {}) => app.inject({ method: 'POST', url, headers, payload });
const challengeFor = async (deviceId) => {
  const res = await post('/auth/attestation/challenge', { deviceId });
  assert.equal(res.statusCode, 200, res.body);
  return (await expectConforms(res, 'POST', '/auth/attestation/challenge')).challenge;
};
const register = (body) => post('/auth/attestation/app-attest/keys', body);

async function registeredKey(deviceId = randomUUID()) {
  const key = iphone.newKey();
  const challenge = await challengeFor(deviceId);
  const body = { deviceId, keyId: key.keyId, challenge, attestation: key.attest(challenge) };
  const res = await register(body);
  assert.equal(res.statusCode, 201, res.body);
  await expectConforms(res, 'POST', '/auth/attestation/app-attest/keys');
  return { key, deviceId, body };
}

// What the app sends with a sign-in.
const assertionHeaders = (key, challenge, counter) => ({
  'x-attestation-platform': 'app-attest',
  'x-attestation-token': key.assert(challenge, counter),
  'x-attestation-key-id': key.keyId,
  'x-attestation-challenge': challenge
});

async function guest(deviceId, headers) {
  const res = await post('/auth/guest', { deviceId }, headers);
  if (res.statusCode === 200) track(json(res).player.id);
  return res;
}

const refusal = (res) => [res.statusCode, json(res).error];

describe('attestation challenge', () => {
  test('is a fresh 32-byte value each time, stored only as a hash', async () => {
    const deviceId = randomUUID();
    const [first, second] = [await challengeFor(deviceId), await challengeFor(deviceId)];
    assert.notEqual(first, second);
    assert.equal(Buffer.from(first, 'base64url').length, 32);
    const rows = await app.prisma.attestationChallenge.findMany({
      where: { deviceHash: createHash('sha256').update(deviceId).digest('hex') }
    });
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => ![first, second].includes(row.id)));
  });

  test('is consumed once, only by its device, and not after it expires', async () => {
    const deviceId = randomUUID();
    const store = app.attestation.challenges;
    const { challenge } = await store.issue(deviceId);
    assert.equal(await store.consume(challenge, randomUUID()), false);
    const claims = await Promise.all([1, 2, 3].map(() => store.consume(challenge, deviceId)));
    assert.equal(claims.filter(Boolean).length, 1);

    const later = createChallengeStore(app.prisma, { now: () => Date.now() + CHALLENGE_TTL_MS + 1000 });
    const expired = await store.issue(deviceId);
    assert.equal(await later.consume(expired.challenge, deviceId), false);
    assert.equal(await store.consume('never-issued', deviceId), false);
  });

  test('refuses a request without a device id', async () => {
    assert.equal((await post('/auth/attestation/challenge', {})).statusCode, 400);
  });
});

describe('App Attest key registration', () => {
  test('stores the key with counter zero, and refuses the same request again', async () => {
    const { key, body } = await registeredKey();
    const row = await app.prisma.appAttestKey.findUnique({ where: { keyId: key.keyId } });
    assert.equal(row.counter, 0n);
    assert.equal(row.environment, 'production');
    assert.deepEqual(Buffer.from(row.publicKey), key.publicKey);

    const replayed = await register(body);
    assert.deepEqual(refusal(replayed), [403, 'attestation_challenge_invalid']);
    await expectConforms(replayed, 'POST', '/auth/attestation/app-attest/keys');
  });

  test('refuses a key registered before', async () => {
    const { key, deviceId } = await registeredKey();
    const challenge = await challengeFor(deviceId);
    const again = await register({ deviceId, keyId: key.keyId, challenge, attestation: key.attest(challenge) });
    assert.deepEqual(refusal(again), [409, 'attestation_key_exists']);
    await expectConforms(again, 'POST', '/auth/attestation/app-attest/keys');
  });

  test('refuses an attestation over another challenge, and stores nothing', async () => {
    const deviceId = randomUUID();
    const key = iphone.newKey();
    const res = await register({
      deviceId, keyId: key.keyId, challenge: await challengeFor(deviceId), attestation: key.attest('something else')
    });
    assert.deepEqual(refusal(res), [403, 'attestation_failed']);
    await expectConforms(res, 'POST', '/auth/attestation/app-attest/keys');
    assert.equal(await app.prisma.appAttestKey.count({ where: { keyId: key.keyId } }), 0);
  });
});

describe('sign-in with an App Attest assertion', () => {
  test('signs a guest in while the counter rises, and refuses a replay', async () => {
    const { key, deviceId } = await registeredKey();
    const first = assertionHeaders(key, await challengeFor(deviceId), 1);
    const signedIn = await guest(deviceId, first);
    assert.equal(signedIn.statusCode, 200, signedIn.body);
    assert.deepEqual(refusal(await guest(deviceId, first)), [403, 'attestation_challenge_invalid']);

    // A new challenge does not revive an old counter.
    assert.deepEqual(refusal(await guest(deviceId, assertionHeaders(key, await challengeFor(deviceId), 1))), [403, 'attestation_failed']);
    assert.equal((await guest(deviceId, assertionHeaders(key, await challengeFor(deviceId), 2))).statusCode, 200);
    const row = await app.prisma.appAttestKey.findUnique({ where: { keyId: key.keyId } });
    assert.equal(row.counter, 2n);
  });

  test('refuses a key used under another device id, and an unregistered key', async () => {
    const { key } = await registeredKey();
    const other = randomUUID();
    const res = await guest(other, assertionHeaders(key, await challengeFor(other), 1));
    assert.deepEqual(refusal(res), [403, 'attestation_key_unknown']);
    await expectConforms(res, 'POST', '/auth/guest');

    const unregistered = iphone.newKey();
    assert.deepEqual(
      refusal(await guest(other, assertionHeaders(unregistered, await challengeFor(other), 1))),
      [403, 'attestation_key_unknown']
    );
  });
});
