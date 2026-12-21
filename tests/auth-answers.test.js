// The answers of the sign-in routes of the app under test, proved against the schemas the OpenAPI document declares for them
// (tests/schema-conformance.js): each real answer must lose nothing in serialisation and must validate against its schema.
// The routes that exist only in development are in auth-dev-answers.test.js, Sign in with Google's in auth-google-answers.test.js.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { PASSWORD, app, attestationHeaders, closeApp, json, linkEmail, newPilot, track } from './helpers.js';
import { expectConforms } from './schema-conformance.js';

before(async () => { await app.ready(); });
after(closeApp);

const post = (url, payload, headers = attestationHeaders) => app.inject({ method: 'POST', url, headers, payload });

describe('POST /auth/login answers', () => {
  test('a session, a wrong password, a missing attestation and a failed validation', async () => {
    const pilot = await newPilot('AuthAnswerLogin');
    const signedIn = await post('/auth/login', { email: pilot.email, password: PASSWORD, deviceId: 'login-test-device-id' });
    assert.equal(signedIn.statusCode, 200, signedIn.body);
    const session = await expectConforms(signedIn, 'POST', '/auth/login');
    assert.equal(session.player.id, pilot.id);
    assert.equal(session.created, undefined);
    assert.ok(session.onboarding.status);

    const wrong = await post('/auth/login', { email: pilot.email, password: 'not-the-password', deviceId: 'login-test-device-id' });
    assert.equal(wrong.statusCode, 401, wrong.body);
    assert.equal((await expectConforms(wrong, 'POST', '/auth/login')).error, 'Invalid user credentials.');

    const unattested = await post('/auth/login', { email: pilot.email, password: PASSWORD, deviceId: 'login-test-device-id' }, {});
    assert.equal(unattested.statusCode, 403, unattested.body);
    assert.equal((await expectConforms(unattested, 'POST', '/auth/login')).error, 'attestation_required');

    const invalid = await post('/auth/login', { email: pilot.email });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal((await expectConforms(invalid, 'POST', '/auth/login')).code, 'FST_ERR_VALIDATION');
  });
});

describe('POST /auth/guest answers', () => {
  test('a new guest, the same guest again, and a device whose guest has been linked (409)', async () => {
    const deviceId = randomUUID();
    const first = await post('/auth/guest', { deviceId });
    assert.equal(first.statusCode, 200, first.body);
    const created = await expectConforms(first, 'POST', '/auth/guest');
    track(created.player.id);
    assert.equal(created.created, true);
    assert.equal(created.player.anonymous, true);

    const again = await post('/auth/guest', { deviceId });
    assert.equal(again.statusCode, 200, again.body);
    assert.equal((await expectConforms(again, 'POST', '/auth/guest')).created, false);

    const email = `guest-answer-${randomBytes(4).toString('hex')}@example.test`;
    const linked = await linkEmail(created, { email, password: PASSWORD });
    assert.equal(linked.statusCode, 200, linked.body);
    const refused = await post('/auth/guest', { deviceId });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.equal((await expectConforms(refused, 'POST', '/auth/guest')).error, 'device_account_linked');

    const invalid = await post('/auth/guest', {});
    assert.equal(invalid.statusCode, 400, invalid.body);
    await expectConforms(invalid, 'POST', '/auth/guest');
  });
});

describe('POST /auth/refresh and /auth/logout answers', () => {
  test('a rotated session, an unknown token, a reused token, and the end of the login', async () => {
    const guest = json(await post('/auth/guest', { deviceId: randomUUID() }));
    track(guest.player.id);

    const rotated = await post('/auth/refresh', { refreshToken: guest.refreshToken }, {});
    assert.equal(rotated.statusCode, 200, rotated.body);
    const session = await expectConforms(rotated, 'POST', '/auth/refresh');
    assert.notEqual(session.refreshToken, guest.refreshToken);

    const reused = await post('/auth/refresh', { refreshToken: guest.refreshToken }, {});
    assert.equal(reused.statusCode, 401, reused.body);
    assert.equal((await expectConforms(reused, 'POST', '/auth/refresh')).error, 'refresh_token_reused');

    const unknown = await post('/auth/refresh', { refreshToken: 'no-such-token' }, {});
    assert.equal(unknown.statusCode, 401, unknown.body);
    assert.equal((await expectConforms(unknown, 'POST', '/auth/refresh')).error, 'invalid_refresh_token');

    const other = json(await post('/auth/guest', { deviceId: randomUUID() }));
    track(other.player.id);
    const out = await post('/auth/logout', { refreshToken: other.refreshToken }, {});
    assert.equal(out.statusCode, 200, out.body);
    assert.equal((await expectConforms(out, 'POST', '/auth/logout')).success, true);

    const invalid = await post('/auth/logout', {}, {});
    assert.equal(invalid.statusCode, 400, invalid.body);
    await expectConforms(invalid, 'POST', '/auth/logout');
  });
});
