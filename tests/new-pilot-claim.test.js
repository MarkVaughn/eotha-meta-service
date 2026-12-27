import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { app, attestationHeaders, call, closeApp, dockedReceipt, json, newPilot, PASSWORD, setCredits } from './helpers.js';
import { NEW_PILOT_PROTECTION_MS, ONBOARDING_STATUS } from '../src/config/onboarding.js';
import { identityClaims } from '../src/lib/identity-claims.js';
import { reissueToken } from '../src/lib/ship.js';

after(closeApp);

const OVER = ['COMPLETED', 'SKIPPED', 'COMPLETED_LEGACY'];
// PILOT_SETUP is what a pilot without a row is shown, never a row's status.
const UNDER_WAY = Object.values(ONBOARDING_STATUS).filter((status) => status !== 'PILOT_SETUP' && !OVER.includes(status));
const portrait = {
  gender: 'male', bodyType: 'slim', age: 'adult', skin: 'tan', eyes: 'grey',
  hair: { style: 'buzz', color: 'black', facial: 'beard' }, accessories: ['visor'], clothes: { style: 'coat', color: 'navy' }
};

const shipOf = (pilot) => app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
const untilOf = async (pilot) => (await shipOf(pilot)).createdAt.getTime() + NEW_PILOT_PROTECTION_MS;
const setStatus = (pilot, status) => app.prisma.playerOnboarding.update({ where: { playerId: pilot.id }, data: { status } });
const ageShip = async (pilot, ageMs) => app.prisma.spaceship.update({
  where: { id: (await shipOf(pilot)).id }, data: { createdAt: new Date(Date.now() - ageMs) }
});

async function named(prefix) {
  const pilot = await newPilot(prefix);
  const res = await call(pilot, 'POST', '/game/onboarding/pilot', { pilotName: 'Orin Vale', gender: 'male', portrait });
  assert.equal(res.statusCode, 200, res.body);
  return { pilot, claims: app.jwt.verify(json(res).token) };
}

const login = async (pilot) => {
  const res = await app.inject({
    method: 'POST', url: '/auth/login', headers: attestationHeaders,
    payload: { email: pilot.email, password: PASSWORD, deviceId: 'login-test-device-id' }
  });
  assert.equal(res.statusCode, 200, res.body);
  return app.jwt.verify(json(res).token);
};

describe('the new_pilot_until_ms claim', () => {
  test('is signed at every status of an onboarding under way, 60 minutes after the ship was created', async () => {
    const { pilot, claims } = await named('NewActive');
    const until = await untilOf(pilot);
    assert.equal(NEW_PILOT_PROTECTION_MS, 60 * 60 * 1000);
    assert.equal(claims.new_pilot_until_ms, until);
    for (const status of UNDER_WAY) {
      await setStatus(pilot, status);
      assert.equal((await login(pilot)).new_pilot_until_ms, until, status);
    }
  });

  test('is left out once the onboarding is over', async () => {
    const { pilot } = await named('NewOver');
    for (const status of OVER) {
      await setStatus(pilot, status);
      assert.equal('new_pilot_until_ms' in await login(pilot), false, status);
    }
  });

  test('is left out of the token skipping the onboarding reissues', async () => {
    const { pilot } = await named('NewSkip');
    const res = await call(pilot, 'POST', '/game/onboarding/skip');
    assert.equal(res.statusCode, 200, res.body);
    assert.equal('new_pilot_until_ms' in app.jwt.verify(json(res).token), false);
  });

  test('is left out for a pilot with no onboarding, or with no ship', async () => {
    const unnamed = await newPilot('NewUnnamed');
    assert.equal('new_pilot_until_ms' in app.jwt.verify(unnamed.token), false);

    const { pilot } = await named('NewNoShip');
    await app.prisma.spaceship.updateMany({ where: { playerId: pilot.id }, data: { active: false } });
    assert.equal('new_pilot_until_ms' in await identityClaims(app.prisma, pilot.id, { hull_tier: 1 }), false);
  });

  test('is left out for a ship older than 60 minutes', async () => {
    const { pilot } = await named('NewOld');
    await ageShip(pilot, NEW_PILOT_PROTECTION_MS - 60_000);
    assert.equal((await login(pilot)).new_pilot_until_ms, await untilOf(pilot));
    await ageShip(pilot, NEW_PILOT_PROTECTION_MS + 1);
    assert.equal('new_pilot_until_ms' in await login(pilot), false);
  });

  test('does not move with a hull change or a new sign-in', async () => {
    const { pilot } = await named('NewFixed');
    await ageShip(pilot, 10 * 60_000);
    const until = await untilOf(pilot);
    await setCredits(pilot, 1_000_000);
    const res = await call(pilot, 'POST', '/ship/upgrade', { componentType: 'HULL', targetTier: 2, dockedReceipt: dockedReceipt(pilot) });
    assert.equal(res.statusCode, 200, res.body);
    const upgraded = app.jwt.verify(json(res).token);
    assert.equal(upgraded.hull_tier, 2);
    assert.equal(upgraded.new_pilot_until_ms, until);
    assert.equal((await login(pilot)).new_pilot_until_ms, until);
  });

  test('is never copied from the caller', async () => {
    const forged = Date.now() + 24 * NEW_PILOT_PROTECTION_MS;
    const { pilot, claims: user } = await named('NewForged');
    const reissue = async () => app.jwt.decode(await reissueToken(
      app, { user: { ...user, new_pilot_until_ms: forged } }, user.ship_attributes, user.factions
    ));
    assert.equal((await reissue()).new_pilot_until_ms, await untilOf(pilot));
    await setStatus(pilot, 'SKIPPED');
    assert.equal('new_pilot_until_ms' in await reissue(), false);
  });
});
