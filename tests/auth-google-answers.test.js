// The answers of the Sign in with Google routes, proved against the schemas the OpenAPI document declares for them
// (tests/schema-conformance.js). Google's own token endpoint is faked at the network edge, as in google-signin.test.js.
import './google-env.js';
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { app, closeApp, newPilot, track } from './helpers.js';
import { expectConforms } from './schema-conformance.js';

before(async () => { await app.ready(); });
after(async () => { await closeApp(); });

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const realFetch = globalThis.fetch;
let googleProfile;
globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input);
  if (!url.startsWith(TOKEN_ENDPOINT)) return realFetch(input, init);
  if (!googleProfile) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } });
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const idToken = `${part({ alg: 'RS256', kid: 'test' })}.${part({
    iss: 'https://accounts.google.com', aud: process.env.GOOGLE_CLIENT_ID, iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600, ...googleProfile
  })}.${randomBytes(8).toString('base64url')}`;
  return new Response(
    JSON.stringify({ access_token: 'ya29.test', id_token: idToken, expires_in: 3600, token_type: 'Bearer', scope: 'openid email profile' }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
};
after(() => { globalThis.fetch = realFetch; });
afterEach(() => { googleProfile = undefined; });

const newProfile = () => {
  const sub = randomUUID();
  return { sub, email: `${sub}@gmail.example.test`, email_verified: true, name: 'Ada Lovelace', picture: 'https://example.test/a.png' };
};
const start = (body = {}, headers = {}) => app.inject({ method: 'POST', url: '/auth/google/start', headers, payload: body });
const cookieHeader = (res) => res.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');

describe('Sign in with Google answers', () => {
  test('start, the redirect back, and the exchange for a session', async () => {
    const started = await start({ returnTo: '/play' });
    assert.equal(started.statusCode, 200, started.body);
    const { url } = await expectConforms(started, 'POST', '/auth/google/start');
    assert.ok(url.startsWith('https://accounts.google.com/'), url);

    googleProfile = newProfile();
    const callback = await app.inject({
      method: 'GET',
      url: `/auth/callback/google?${new URLSearchParams({ code: 'google-auth-code', state: new URL(url).searchParams.get('state') })}`,
      headers: { cookie: cookieHeader(started) }
    });
    assert.equal(callback.statusCode, 302, callback.body);
    const code = new URLSearchParams(new URL(callback.headers.location).hash.slice(1)).get('eotha_auth_code');
    assert.ok(code, callback.headers.location);

    const exchanged = await app.inject({ method: 'POST', url: '/auth/google/exchange', payload: { code } });
    assert.equal(exchanged.statusCode, 200, exchanged.body);
    const session = await expectConforms(exchanged, 'POST', '/auth/google/exchange');
    track(session.player.id);
    assert.equal(session.created, true);

    const replayed = await app.inject({ method: 'POST', url: '/auth/google/exchange', payload: { code } });
    assert.equal(replayed.statusCode, 401, replayed.body);
    assert.equal((await expectConforms(replayed, 'POST', '/auth/google/exchange')).error, 'invalid_code');
  });

  test('the refusals of start: a return address off this origin, a bad token, an account already linked, a failed validation', async () => {
    const offOrigin = await start({ returnTo: 'https://evil.example/' });
    assert.equal(offOrigin.statusCode, 400, offOrigin.body);
    assert.equal((await expectConforms(offOrigin, 'POST', '/auth/google/start')).error, 'invalid_return_to');

    const garbage = await start({}, { authorization: 'Bearer not-a-token' });
    assert.equal(garbage.statusCode, 401, garbage.body);
    await expectConforms(garbage, 'POST', '/auth/google/start');

    const pilot = await newPilot('GoogleAnswerLinked');
    const linked = await start({}, pilot.headers);
    assert.equal(linked.statusCode, 409, linked.body);
    assert.equal((await expectConforms(linked, 'POST', '/auth/google/start')).error, 'already_linked');

    const invalid = await start({ returnTo: 'x'.repeat(513) });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal((await expectConforms(invalid, 'POST', '/auth/google/start')).code, 'FST_ERR_VALIDATION');
  });

  test('exchange: an unknown code, a failed validation', async () => {
    const unknown = await app.inject({ method: 'POST', url: '/auth/google/exchange', payload: { code: 'no-such-code' } });
    assert.equal(unknown.statusCode, 401, unknown.body);
    assert.equal((await expectConforms(unknown, 'POST', '/auth/google/exchange')).error, 'invalid_code');

    const invalid = await app.inject({ method: 'POST', url: '/auth/google/exchange', payload: {} });
    assert.equal(invalid.statusCode, 400, invalid.body);
    await expectConforms(invalid, 'POST', '/auth/google/exchange');
  });
});
