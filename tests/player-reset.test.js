// POST /auth/player/reset: the signed-in pilot, and only that pilot, is destroyed with everything it owns.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import {
  addCrew, app, attestationHeaders, call, closeApp, json, newPilot, PASSWORD, track
} from './helpers.js';
import { errorHandler } from '../src/lib/error-handler.js';

before(async () => { await app.ready(); });
after(async () => { await closeApp(); });

const reset = (pilot, payload) => call(pilot, 'POST', '/auth/player/reset', payload);
const refresh = (refreshToken) => app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken } });
const login = (pilot) => app.inject({
  method: 'POST', url: '/auth/login', headers: attestationHeaders,
  payload: { email: pilot.email, password: PASSWORD, deviceId: 'login-test-device-id' }
});
const guest = async (deviceId) => {
  const res = await app.inject({ method: 'POST', url: '/auth/guest', headers: attestationHeaders, payload: { deviceId } });
  assert.equal(res.statusCode, 200, res.body);
  const session = json(res);
  track(session.player.id);
  return { ...session, id: session.player.id, headers: { authorization: `Bearer ${session.token}` } };
};

const rowsOf = async (id) => ({
  player: await app.prisma.player.count({ where: { id } }),
  ships: await app.prisma.spaceship.count({ where: { playerId: id } }),
  crew: await app.prisma.crewMember.count({ where: { playerId: id } }),
  captain: await app.prisma.captain.count({ where: { playerId: id } }),
  harbor: await app.prisma.spaceHarbor.count({ where: { playerId: id } }),
  ledger: await app.prisma.creditLedger.count({ where: { playerId: id } }),
  logins: await app.prisma.authSession.count({ where: { userId: id } }),
  refreshTokens: await app.prisma.refreshToken.count({ where: { playerId: id } })
});
const assertNothingLeft = async (id) => {
  for (const [name, count] of Object.entries(await rowsOf(id))) assert.equal(count, 0, name);
};

const assertRevoked = async (pilot) => {
  for (const [method, url, payload] of [
    ['GET', '/ship/loadout'], ['GET', '/game/credits'], ['GET', '/game/crew'],
    ['POST', '/game/session', {}], ['POST', '/auth/player/reset']
  ]) {
    const res = await call(pilot, method, url, payload);
    assert.equal(res.statusCode, 401, `${method} ${url}: ${res.body}`);
    assert.equal(json(res).code, 'session_revoked');
  }
};

describe('POST /auth/player/reset', () => {
  test('destroys the calling pilot and everything it owns, and no other pilot', async () => {
    const pilot = await newPilot('Reset', { keepStartingCredits: true });
    const other = await newPilot('Bystander');
    const signedIn = json(await login(pilot));
    await addCrew(pilot);
    await addCrew(other);
    const before = await rowsOf(pilot.id);
    for (const [name, count] of Object.entries(before)) assert.ok(count > 0, name);
    const bystander = await rowsOf(other.id);

    const res = await reset(pilot);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(json(res), { reset: true });

    await assertNothingLeft(pilot.id);
    assert.deepEqual(await rowsOf(other.id), bystander);
    await assertRevoked(pilot);
    assert.equal((await refresh(signedIn.refreshToken)).statusCode, 401);
    assert.equal((await login(pilot)).statusCode, 401);
    assert.equal((await call(other, 'GET', '/ship/loadout')).statusCode, 200);
  });

  test('refuses a body that names a target, and takes an empty one', async () => {
    const pilot = await newPilot('ResetBody');
    const other = await newPilot('ResetTarget');
    for (const body of [{ id: other.id }, { playerId: other.id }, { email: other.email }]) {
      const res = await reset(pilot, body);
      assert.equal(res.statusCode, 400, res.body);
      assert.equal(json(res).code, 'FST_ERR_VALIDATION');
    }
    assert.equal((await rowsOf(pilot.id)).player, 1);

    assert.equal((await reset(pilot, {})).statusCode, 200);
    assert.equal((await rowsOf(pilot.id)).player, 0);
    assert.equal((await rowsOf(other.id)).player, 1);
  });

  test('needs a session token', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/player/reset' });
    assert.equal(res.statusCode, 401, res.body);
  });

  test('works for a token that names no login, as a dev-login token does', async () => {
    const pilot = await newPilot('ResetDev');
    const devLike = { headers: { authorization: `Bearer ${app.signSession({ sub: pilot.id })}` } };
    assert.equal((await reset(devLike)).statusCode, 200);
    await assertNothingLeft(pilot.id);
    await assertRevoked(devLike);
  });

  test('a guest device starts over with a new pilot', async () => {
    const deviceId = randomUUID();
    const first = await guest(deviceId);
    assert.equal((await reset(first)).statusCode, 200);
    await assertNothingLeft(first.id);
    assert.equal((await refresh(first.refreshToken)).statusCode, 401);

    const second = await guest(deviceId);
    assert.equal(second.created, true);
    assert.notEqual(second.id, first.id);
  });

  test('requests of the pilot running at the same moment neither fail with 500 nor leave rows', async () => {
    for (let round = 0; round < 5; round++) {
      const pilot = await newPilot('ResetRace', { keepStartingCredits: true });
      const signedIn = json(await login(pilot));
      const responses = await Promise.all([
        call(pilot, 'GET', '/ship/loadout'),
        call(pilot, 'POST', '/game/session', {}),
        call(pilot, 'POST', '/game/trade/sell', { resource: 'METAL', quantity: 1 }),
        reset(pilot),
        call(pilot, 'GET', '/game/crew'),
        call(pilot, 'POST', '/game/crew/board', {}),
        refresh(signedIn.refreshToken),
        login(pilot)
      ]);
      for (const res of responses) assert.ok(res.statusCode < 500, `${res.statusCode}: ${res.body}`);
      assert.equal(responses[3].statusCode, 200, responses[3].body);
      await assertNothingLeft(pilot.id);
    }
  });

  test('every column that holds a pilot id goes with the pilot', async () => {
    const uncascaded = await app.prisma.$queryRaw`
      SELECT c.table_name::text AS "table", c.column_name::text AS "column"
      FROM information_schema.columns c
      WHERE c.table_schema = current_schema() AND c.column_name IN ('playerId', 'pilotId', 'userId')
        AND NOT EXISTS (
          SELECT 1 FROM pg_constraint k
          JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
          WHERE k.contype = 'f' AND k.confdeltype = 'c' AND k.confrelid = '"Player"'::regclass
            AND k.conrelid = format('%I.%I', c.table_schema, c.table_name)::regclass AND a.attname = c.column_name
        )`;
    assert.deepEqual(uncascaded, []);
  });
});

describe('a request that fails under a reset', () => {
  // A stand-in server: the race itself cannot be timed from outside.
  async function failing(players) {
    const server = Fastify();
    server.decorate('prisma', { player: { count: async () => players } });
    server.setErrorHandler(errorHandler);
    server.get('/fails', async (request) => {
      request.pilotId = randomUUID();
      throw new Error('the row is gone');
    });
    const res = await server.inject({ method: 'GET', url: '/fails' });
    await server.close();
    return res;
  }

  test('is answered 401 when its pilot is gone, and 500 when the pilot is still there', async () => {
    const gone = await failing(0);
    assert.equal(gone.statusCode, 401, gone.body);
    assert.equal(json(gone).code, 'session_revoked');
    assert.equal((await failing(1)).statusCode, 500);
  });
});
