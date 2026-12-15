// REFUSE_STALE_TOKENS: a token signed before the pilot's latest penalty is refused on writes. The switch is read once
// at import, so this file sets it before it loads the app.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.REFUSE_STALE_TOKENS = 'true';
const { app, attestationHeaders, call, closeApp, json, newPilot, PASSWORD } = await import('./helpers.js');

before(async () => { await app.ready(); });
after(async () => { await closeApp(); });

// Stands in for a settlement, which raises the revision under the pilot's lock.
const penalise = (pilot) =>
  app.prisma.player.update({ where: { id: pilot.id }, data: { authorityRevision: { increment: 1 } } });
const write = (pilot) => call(pilot, 'POST', '/game/session', {});

describe('a token behind the authority revision', () => {
  test('is refused on writes and still reads; a new token writes again', async () => {
    const pilot = await newPilot('Stale');
    assert.equal((await write(pilot)).statusCode, 200);

    await penalise(pilot);
    const refused = await write(pilot);
    assert.equal(refused.statusCode, 401, refused.body);
    assert.equal(json(refused).code, 'token_stale');
    assert.equal((await call(pilot, 'GET', '/ship/loadout')).statusCode, 200);

    const login = await app.inject({
      method: 'POST', url: '/auth/login', headers: attestationHeaders,
      payload: { email: pilot.email, password: PASSWORD, deviceId: 'login-test-device-id' }
    });
    assert.equal(login.statusCode, 200, login.body);
    const fresh = { ...pilot, headers: { authorization: `Bearer ${json(login).token}` } };
    assert.equal((await write(fresh)).statusCode, 200);
  });
});
