import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { app, attestationHeaders, call, closeApp, json, newPilot, PASSWORD } from './helpers.js';
import { formatCallSign } from '../src/lib/contracts/callsigns.js';
import { claimRegistrationTail, isCleanTail, playerCallSign, randomTail } from '../src/lib/callsign.js';
import { reissueToken } from '../src/lib/ship.js';

after(closeApp);

const vectors = JSON.parse(readFileSync(new URL('./fixtures/contracts/callsign_vectors.json', import.meta.url)));
const backfillSql = readFileSync(new URL('../prisma/migrations/20261213000000_onboarding_call_signs/migration.sql', import.meta.url), 'utf8')
  .match(/DO \$\$[\s\S]*?END \$\$;/)[0];

const shipOf = (pilot) => app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
const login = async (pilot) => {
  const res = await app.inject({
    method: 'POST', url: '/auth/login', headers: attestationHeaders,
    payload: { email: pilot.email, password: PASSWORD, deviceId: 'login-test-device-id' }
  });
  assert.equal(res.statusCode, 200, res.body);
  return app.jwt.verify(json(res).token);
};
const portrait = {
  gender: 'male', bodyType: 'slim', age: 'adult', skin: 'tan', eyes: 'grey',
  hair: { style: 'buzz', color: 'black', facial: 'beard' }, accessories: ['visor'], clothes: { style: 'coat', color: 'navy' }
};

describe('call sign tails', () => {
  test('the vendored formatter matches the contracts vectors', () => {
    for (const { faction, hull_tier: hullTier, kind, tail, call_sign: callSign } of vectors.format) {
      assert.equal(formatCallSign({ faction, hullTier, kind, tail }), callSign);
    }
  });

  test('a player ship takes its prefix from the colors flown and its class from the hull, keeping its tail', () => {
    assert.equal(playerCallSign('4K9R', null, 1), 'δ-LP-4K9R');
    assert.equal(playerCallSign('4K9R', 'alpha', 3), 'α-MP-4K9R');
    assert.equal(playerCallSign('4K9R', 'gamma', 5), 'γ-CP-4K9R');
    assert.equal(playerCallSign(null, 'alpha', 3), null);
  });

  test('refuses a tail that is malformed or spells something', () => {
    assert.equal(isCleanTail('4K9R'), true);
    for (const tail of ['ABCD', '1234', 'A55X', '4SS2', 'SH1T', '5EX2', '1488', 'KKK7', 'CUN7', '4K9', '4K9I']) {
      assert.equal(isCleanTail(tail), false, tail);
    }
  });

  test('draws again until the tail is clean', () => {
    const picks = [...'ABCD4K9R'].map((c) => 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789'.indexOf(c));
    assert.equal(randomTail(() => picks.shift()), '4K9R');
  });

  test('never hands out a tail another ship flies', async () => {
    const pilot = await newPilot('Tail');
    const taken = (await shipOf(pilot)).registrationTail;
    const draws = [taken, taken, 'Z9Z9'];
    await app.prisma.spaceship.updateMany({ where: { registrationTail: 'Z9Z9' }, data: { registrationTail: null } });
    assert.equal(await app.prisma.$transaction((tx) => claimRegistrationTail(tx, () => draws.shift())), 'Z9Z9');
  });

  test('a ship without a tail gets one when it is next read', async () => {
    const pilot = await newPilot('Lazy');
    const ship = await shipOf(pilot);
    await app.prisma.spaceship.update({ where: { id: ship.id }, data: { registrationTail: null } });
    assert.equal((await call(pilot, 'GET', '/ship/loadout')).statusCode, 200);
    assert.equal(isCleanTail((await shipOf(pilot)).registrationTail), true);
  });

  test('the migration gives every ship without one a clean tail and leaves the others', async () => {
    const [old, kept] = [await newPilot('Backfill'), await newPilot('Kept')];
    const before = (await shipOf(kept)).registrationTail;
    await app.prisma.spaceship.update({ where: { id: (await shipOf(old)).id }, data: { registrationTail: null } });
    await app.prisma.$executeRawUnsafe(backfillSql);
    assert.equal(isCleanTail((await shipOf(old)).registrationTail), true);
    assert.equal((await shipOf(kept)).registrationTail, before);
  });
});

describe('identity claims of the session token', () => {
  test('the first sign-in names the ship, and no pilot who has not been named', async () => {
    const pilot = await newPilot('Claims');
    const claims = app.jwt.verify(pilot.token);
    const ship = await shipOf(pilot);
    assert.equal(claims.ship_id, ship.id);
    assert.equal(claims.ship_callsign, `δ-LP-${ship.registrationTail}`);
    assert.equal(claims.hull_tier, 1);
    assert.equal(claims.player_hails, true);
    assert.equal(claims.onboarding_m7, false);
    for (const key of ['pilot_name', 'pilot_gender', 'pilot_portrait']) assert.equal(key in claims, false, key);
  });

  test('carries the pilot, with the portrait as PortraitAttributes and never a seed', async () => {
    const pilot = await newPilot('Portrait');
    const named = await call(pilot, 'POST', '/game/onboarding/pilot', { pilotName: 'Orin Vale', gender: 'male', portrait });
    assert.equal(named.statusCode, 200, named.body);
    for (const claims of [app.jwt.verify(json(named).token), await login(pilot)]) {
      assert.equal(claims.pilot_name, 'Orin Vale');
      assert.equal(claims.pilot_gender, 'male');
      assert.deepEqual(claims.pilot_portrait, {
        kit_version: 'p1', body_type: 'slim', age: 'adult', skin: 'tan', eyes: 'grey', hair_style: 'buzz', hair_color: 'black',
        facial_hair: 'beard', accessories: ['visor'], clothes_color: 'navy'
      });
    }
  });

  test('a reissued token reads them again and never copies the caller', async () => {
    const pilot = await newPilot('Stale');
    const ship = await shipOf(pilot);
    await app.prisma.player.update({ where: { id: pilot.id }, data: { activeColorsFactionId: 'beta' } });
    const user = app.jwt.decode(pilot.token);
    const stale = { ...user, ship_callsign: 'γ-CP-0AAA', hull_tier: 5, pilot_name: 'Forged', player_hails: false, onboarding_m7: true };
    const claims = app.jwt.decode(await reissueToken(app, { user: stale }, user.ship_attributes, user.factions));
    assert.equal(claims.ship_callsign, `β-LP-${ship.registrationTail}`);
    assert.equal(claims.hull_tier, 1);
    assert.equal(claims.player_hails, true);
    assert.equal(claims.onboarding_m7, false);
    assert.equal('pilot_name' in claims, false);
  });

  test('turning player hails off reissues the token, and it stays off', async () => {
    const pilot = await newPilot('Hails');
    const res = await call(pilot, 'POST', '/game/settings/player-hails', { playerHails: false });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).playerHails, false);
    assert.equal(app.jwt.verify(json(res).token).player_hails, false);
    assert.equal((await login(pilot)).player_hails, false);
    assert.equal((await call(pilot, 'POST', '/game/settings/player-hails', {})).statusCode, 400);
  });
});
