// POST /auth/google/native and /auth/apple/native with ID tokens signed by a test key that stands in for the provider's
// published keys, which are the only thing faked: Better Auth verifies the tokens as it would real ones.
import './native-env.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { app, attestationHeaders, closeApp, json, track } from './helpers.js';
import { expectConforms } from './schema-conformance.js';
import { ACCOUNT_STARTING_CREDITS } from '../src/config/auth.js';

const PROVIDERS = {
  google: {
    keys: 'https://www.googleapis.com/oauth2/v3/certs',
    issuer: 'https://accounts.google.com',
    audience: process.env.GOOGLE_CLIENT_ID
  },
  apple: { keys: 'https://appleid.apple.com/auth/keys', issuer: 'https://appleid.apple.com', audience: 'com.eotha.test' }
};

const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const strangerKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...signingKey.publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' }] };

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input);
  if (!Object.values(PROVIDERS).some(({ keys }) => url === keys)) return realFetch(input, init);
  return new Response(JSON.stringify(jwks), { status: 200, headers: { 'content-type': 'application/json' } });
};

before(async () => { await app.ready(); });
after(async () => {
  globalThis.fetch = realFetch;
  await closeApp();
});

const person = () => {
  const sub = randomUUID();
  return { sub, email: `${sub}@example.test`, email_verified: true };
};

const idToken = (provider, claims, { audience, key = signingKey } = {}) => new SignJWT(claims)
  .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
  .setIssuer(PROVIDERS[provider].issuer)
  .setAudience(audience ?? PROVIDERS[provider].audience)
  .setIssuedAt()
  .setExpirationTime('5m')
  .sign(key.privateKey);

const challengeFor = async (deviceId) =>
  json(await app.inject({ method: 'POST', url: '/auth/attestation/challenge', payload: { deviceId } })).challenge;

/** The body an app sends: a challenge, and a token whose nonce claim is made from it. */
async function body(provider, who, { claim = (nonce) => nonce, deviceId = randomUUID(), ...options } = {}) {
  const nonce = await challengeFor(deviceId);
  return { idToken: await idToken(provider, { ...who, nonce: claim(nonce) }, options), nonce, deviceId };
}

async function send(provider, payload, headers = {}) {
  const res = await app.inject({ method: 'POST', url: `/auth/${provider}/native`, headers: { ...attestationHeaders, ...headers }, payload });
  if (res.statusCode === 200) track(json(res).player.id);
  return res;
}

async function signIn(provider, who, options, headers) {
  const res = await send(provider, await body(provider, who, options), headers);
  assert.equal(res.statusCode, 200, res.body);
  return expectConforms(res, 'POST', `/auth/${provider}/native`);
}

async function refused(provider, payload, headers) {
  const res = await send(provider, payload, headers);
  await expectConforms(res, 'POST', `/auth/${provider}/native`);
  return [res.statusCode, json(res).error];
}

async function newGuest() {
  const deviceId = randomUUID();
  const res = await app.inject({ method: 'POST', url: '/auth/guest', headers: attestationHeaders, payload: { deviceId } });
  assert.equal(res.statusCode, 200, res.body);
  const session = json(res);
  track(session.player.id);
  return { ...session, deviceId, bearer: { authorization: `Bearer ${session.token}` } };
}

for (const provider of ['google', 'apple']) {
  describe(`native sign-in with ${provider}`, () => {
    test('creates a player with the account credits once, then signs the same one in', async () => {
      const who = person();
      const first = await signIn(provider, who);
      assert.equal(first.created, true);
      assert.equal(first.player.anonymous, false);
      const row = await app.prisma.player.findUnique({ where: { id: first.player.id } });
      assert.equal(row.credits, ACCOUNT_STARTING_CREDITS);

      const again = await signIn(provider, who);
      assert.equal(again.created, false);
      assert.equal(again.player.id, first.player.id);
      assert.notEqual(again.refreshToken, first.refreshToken);
      const refreshed = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: again.refreshToken } });
      assert.equal(refreshed.statusCode, 200, refreshed.body);
    });

    test('links a guest in place, and a repeat of the link is accepted', async () => {
      const guest = await newGuest();
      const who = person();
      const linked = await signIn(provider, who, {}, guest.bearer);
      assert.equal(linked.player.id, guest.player.id);
      assert.equal(linked.player.anonymous, false);
      assert.equal(linked.created, false);
      assert.equal((await signIn(provider, who, {}, guest.bearer)).player.id, guest.player.id);
      assert.equal((await signIn(provider, who)).player.id, guest.player.id);
      // The link session Better Auth needed is gone; what is left are the logins.
      const logins = await app.prisma.authSession.count({ where: { userId: guest.player.id } });
      assert.equal(logins, 4);

      const device = await app.inject({ method: 'POST', url: '/auth/guest', headers: attestationHeaders, payload: { deviceId: guest.deviceId } });
      assert.equal(json(device).error, 'device_account_linked');
    });

    test('refuses to take another player\'s identity, or to give a linked player a second one', async () => {
      const who = person();
      const owner = await signIn(provider, who);
      const guest = await newGuest();
      assert.deepEqual(await refused(provider, await body(provider, who), guest.bearer), [409, 'identity_already_linked']);
      const ownerBearer = { authorization: `Bearer ${owner.token}` };
      assert.deepEqual(await refused(provider, await body(provider, person()), ownerBearer), [409, 'already_linked']);
    });

    test('takes a nonce once, from its own device, matching the token', async () => {
      const used = await body(provider, person());
      assert.equal((await send(provider, used)).statusCode, 200);
      assert.deepEqual(await refused(provider, used), [401, 'invalid_nonce']);

      const elsewhere = await body(provider, person());
      assert.deepEqual(await refused(provider, { ...elsewhere, deviceId: randomUUID() }), [401, 'invalid_nonce']);

      const mismatched = await body(provider, person(), { claim: () => 'another-nonce' });
      assert.deepEqual(await refused(provider, mismatched), [401, 'invalid_id_token']);
    });

    test('refuses a token for another app or signed by another key, and creates nothing', async () => {
      for (const options of [{ audience: 'someone-else' }, { key: strangerKey }]) {
        const who = person();
        assert.deepEqual(await refused(provider, await body(provider, who, options)), [401, 'invalid_id_token']);
        assert.equal(await app.prisma.account.count({ where: { accountId: who.sub } }), 0);
      }
    });

    test('needs attestation', async () => {
      const res = await app.inject({ method: 'POST', url: `/auth/${provider}/native`, payload: await body(provider, person()) });
      assert.deepEqual([res.statusCode, json(res).error], [403, 'attestation_required']);
      await expectConforms(res, 'POST', `/auth/${provider}/native`);
    });
  });
}

describe('what differs between the providers', () => {
  test('Google accepts the iPhone client id as audience', async () => {
    const session = await signIn('google', person(), { audience: 'test-ios-client-id.apps.googleusercontent.com' });
    assert.equal(session.created, true);
  });

  test('Apple accepts the SHA-256 of the nonce, which its sheet is often given', async () => {
    const session = await signIn('apple', person(), { claim: (nonce) => createHash('sha256').update(nonce).digest('hex') });
    assert.equal(session.created, true);
  });

  test('an Apple identity with no email gets a placeholder address', async () => {
    const who = { sub: randomUUID() };
    const session = await signIn('apple', who);
    const row = await app.prisma.player.findUnique({ where: { id: session.player.id } });
    assert.equal(row.email, `${who.sub}@apple.eotha.invalid`);
  });

  test('a new identity never attaches itself to a player with the same email', async () => {
    const who = person();
    const google = await signIn('google', who);
    assert.deepEqual(await refused('apple', await body('apple', { ...person(), email: who.email })), [409, 'email_in_use']);
    assert.equal(await app.prisma.account.count({ where: { userId: google.player.id } }), 1);
  });
});
