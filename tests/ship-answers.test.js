// The answers of the /ship routes, proved against the schemas the OpenAPI document declares for them: each real answer must
// lose nothing in serialisation and must validate against its declared schema (tests/schema-conformance.js).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { app, attestationHeaders, call, closeApp, dockedReceipt, json, newPilot, setCredits, track } from './helpers.js';
import { expectConforms } from './schema-conformance.js';
import { DockableKind, Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';

before(async () => { await app.ready(); });
after(closeApp);

const upgrade = (pilot, body, receipt = dockedReceipt(pilot)) =>
  call(pilot, 'POST', '/ship/upgrade', { dockedReceipt: receipt, ...body });
const repair = (pilot, body = {}, receipt = dockedReceipt(pilot)) =>
  call(pilot, 'POST', '/ship/repair', { dockedReceipt: receipt, ...body });

// Wears the named components of the pilot's active ship to the given health.
async function wear(pilot, healthByType) {
  await call(pilot, 'GET', '/ship/loadout');
  const ship = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
  for (const [type, healthPct] of Object.entries(healthByType)) {
    await app.prisma.shipComponentRecord.updateMany({ where: { spaceshipId: ship.id, type }, data: { healthPct } });
  }
}

describe('GET /ship/loadout answers', () => {
  test('a new pilot\'s loadout, and one with worn parts', async () => {
    const pilot = await newPilot('ShipAnswerLoadout');
    const fresh = await call(pilot, 'GET', '/ship/loadout');
    assert.equal(fresh.statusCode, 200, fresh.body);
    await expectConforms(fresh, 'GET', '/ship/loadout');

    await wear(pilot, { HULL: 60, ENGINES: 35 });
    const worn = await call(pilot, 'GET', '/ship/loadout');
    assert.equal(worn.statusCode, 200, worn.body);
    const body = await expectConforms(worn, 'GET', '/ship/loadout');
    assert.ok(body.components.find((c) => c.type === 'HULL').repairCost > 0);
  });

  test('no token: 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/ship/loadout' });
    assert.equal(res.statusCode, 401);
    const body = await expectConforms(res, 'GET', '/ship/loadout');
    assert.equal(body.error, 'Unauthorized credentials');
  });
});

describe('POST /ship/dev/passengers answers', () => {
  test('the loadout with a token; a count over the capacity; a failed validation', async () => {
    const pilot = await newPilot('ShipAnswerPax');
    const ok = await call(pilot, 'POST', '/ship/dev/passengers', { passengersAboard: 2 });
    assert.equal(ok.statusCode, 200, ok.body);
    await expectConforms(ok, 'POST', '/ship/dev/passengers');

    const over = await call(pilot, 'POST', '/ship/dev/passengers', { passengersAboard: 99 });
    assert.equal(over.statusCode, 400, over.body);
    const refusal = await expectConforms(over, 'POST', '/ship/dev/passengers');
    assert.equal(refusal.code, 'passengers_exceed_capacity');
    assert.ok(refusal.passenger_capacity > 0);

    const invalid = await call(pilot, 'POST', '/ship/dev/passengers', { passengersAboard: -1 });
    assert.equal(invalid.statusCode, 400, invalid.body);
    const validation = await expectConforms(invalid, 'POST', '/ship/dev/passengers');
    assert.equal(validation.code, 'FST_ERR_VALIDATION');
  });
});

describe('POST /ship/upgrade answers', () => {
  test('a purchase at an independent dock, and at a faction dock (a standing band)', async () => {
    const pilot = await newPilot('ShipAnswerUpgrade');
    await setCredits(pilot, 1_000_000);
    const independent = await upgrade(pilot, { componentType: 'HULL', targetTier: 2 });
    assert.equal(independent.statusCode, 200, independent.body);
    const body = await expectConforms(independent, 'POST', '/ship/upgrade');
    assert.equal(body.standingBand, null);
    assert.equal(body.blackMarket, false);

    const faction = await upgrade(pilot, { componentType: 'SENSORS', targetTier: 2, qualityGrade: 'ARTISAN' }, dockedReceipt(pilot, { controllingFactionId: 'alpha' }));
    assert.equal(faction.statusCode, 200, faction.body);
    const bought = await expectConforms(faction, 'POST', '/ship/upgrade');
    assert.equal(typeof bought.standingBand, 'string');
    assert.equal(bought.qualityGrade, 'ARTISAN');
  });

  test('the 400s: validation, a tier the part does not have, a tier above the hull cap', async () => {
    const pilot = await newPilot('ShipAnswerUpgrade400');
    await setCredits(pilot, 1_000_000);
    const invalid = await call(pilot, 'POST', '/ship/upgrade', { componentType: 'NOT_A_PART', targetTier: 1 });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal((await expectConforms(invalid, 'POST', '/ship/upgrade')).code, 'FST_ERR_VALIDATION');

    const beyond = await upgrade(pilot, { componentType: 'LANDER', targetTier: 5 });
    assert.equal(beyond.statusCode, 400, beyond.body);
    const maxTier = await expectConforms(beyond, 'POST', '/ship/upgrade');
    assert.equal(maxTier.code, 'tier_above_component_max');
    assert.equal(typeof maxTier.maxTier, 'number');

    const capped = await upgrade(pilot, { componentType: 'WEAPONS', targetTier: 5 });
    assert.equal(capped.statusCode, 400, capped.body);
    const cap = await expectConforms(capped, 'POST', '/ship/upgrade');
    assert.equal(cap.code, 'tier_above_hull_cap');
    assert.equal(typeof cap.hullTier, 'number');

    const essential = await upgrade(pilot, { componentType: 'ENGINES', targetTier: 0 });
    assert.equal(essential.statusCode, 400, essential.body);
    await expectConforms(essential, 'POST', '/ship/upgrade');
  });

  test('402: the balance does not cover the price', async () => {
    const pilot = await newPilot('ShipAnswerUpgrade402');
    await setCredits(pilot, 1_000_000);
    assert.equal((await upgrade(pilot, { componentType: 'HULL', targetTier: 2 })).statusCode, 200);
    await setCredits(pilot, 1);
    const broke = await upgrade(pilot, { componentType: 'SENSORS', targetTier: 2 });
    assert.equal(broke.statusCode, 402, broke.body);
    const body = await expectConforms(broke, 'POST', '/ship/upgrade');
    assert.equal(body.credits, 1);
    assert.ok(body.cost > 1);
  });

  test('402 berth_fee_unpaid at the guild shipyard', async () => {
    const pilot = await newPilot('ShipAnswerUpgradeBerth');
    await setCredits(pilot, 1_000_000);
    const yard = dockedReceipt(pilot, { dockableKind: DockableKind.DOCKABLE_KIND_SHIPYARD, wealth: Wealth.WEALTH_THRIVING });
    const res = await upgrade(pilot, { componentType: 'SENSORS', targetTier: 2 }, yard);
    assert.equal(res.statusCode, 402, res.body);
    const body = await expectConforms(res, 'POST', '/ship/upgrade');
    assert.equal(body.code, 'berth_fee_unpaid');
    assert.equal(body.station_id, yard.dockedEntityId);
    assert.equal(typeof body.fee_credits, 'number');
  });

  test('403: no receipt, another pilot\'s receipt, a station lockout, a dock that stocks too little', async () => {
    const pilot = await newPilot('ShipAnswerUpgrade403');
    const other = await newPilot('ShipAnswerUpgrade403Other');
    await setCredits(pilot, 1_000_000);

    const missing = await call(pilot, 'POST', '/ship/upgrade', { componentType: 'SENSORS', targetTier: 2 });
    assert.equal(missing.statusCode, 403, missing.body);
    assert.equal((await expectConforms(missing, 'POST', '/ship/upgrade')).code, 'docked_receipt_required');

    const stolen = await upgrade(pilot, { componentType: 'SENSORS', targetTier: 2 }, dockedReceipt(other));
    assert.equal(stolen.statusCode, 403, stolen.body);
    assert.equal((await expectConforms(stolen, 'POST', '/ship/upgrade')).code, 'docked_receipt_invalid');

    const locked = dockedReceipt(pilot);
    await app.prisma.stationLockout.create({
      data: { playerId: pilot.id, stationId: locked.dockedEntityId, until: new Date(Date.now() + 600_000), tier: 0 }
    });
    const lockout = await upgrade(pilot, { componentType: 'SENSORS', targetTier: 2 }, locked);
    assert.equal(lockout.statusCode, 403, lockout.body);
    const barred = await expectConforms(lockout, 'POST', '/ship/upgrade');
    assert.equal(barred.code, 'station_locked_out');
    assert.equal(barred.station_id, locked.dockedEntityId);
    assert.ok(barred.remaining_ms > 0);

    const nothing = await upgrade(pilot, { componentType: 'SENSORS', targetTier: 2 }, dockedReceipt(pilot, { outfittingStock: [] }));
    assert.equal(nothing.statusCode, 403, nothing.body);
    const notStocked = await expectConforms(nothing, 'POST', '/ship/upgrade');
    assert.equal(notStocked.code, 'component_not_stocked');
    assert.equal(notStocked.componentType, 'SENSORS');

    // ComponentType 11 is SENSORS; the dock stocks it only to tier 1.
    const low = await upgrade(pilot, { componentType: 'SENSORS', targetTier: 2 }, dockedReceipt(pilot, { outfittingStock: [{ componentType: 11, maxTier: 1 }] }));
    assert.equal(low.statusCode, 403, low.body);
    assert.equal((await expectConforms(low, 'POST', '/ship/upgrade')).code, 'tier_not_stocked');

    // The dock stocks BASIC grade only (bit 2 of the quality mask).
    const grade = await upgrade(pilot, { componentType: 'SENSORS', targetTier: 2, qualityGrade: 'CHEAP' }, dockedReceipt(pilot, { stockedQualityMask: 0b0100 }));
    assert.equal(grade.statusCode, 403, grade.body);
    const quality = await expectConforms(grade, 'POST', '/ship/upgrade');
    assert.equal(quality.code, 'quality_not_stocked');
    assert.equal(quality.qualityGrade, 'CHEAP');
  });

  test('403: a guest cannot upgrade the hull until an account is linked', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/guest', headers: attestationHeaders, payload: { deviceId: randomUUID() } });
    assert.equal(res.statusCode, 200, res.body);
    const session = json(res);
    track(session.player.id);
    const guest = { id: session.player.id, headers: { authorization: `Bearer ${session.token}` } };
    await setCredits(guest, 1_000_000);
    const locked = await upgrade(guest, { componentType: 'HULL', targetTier: 2 });
    assert.equal(locked.statusCode, 403, locked.body);
    assert.equal((await expectConforms(locked, 'POST', '/ship/upgrade')).code, 'guest_hull_locked');
  });
});

describe('POST /ship/repair answers', () => {
  test('a repair, then nothing left to repair (409)', async () => {
    const pilot = await newPilot('ShipAnswerRepair');
    await setCredits(pilot, 100_000);
    await wear(pilot, { HULL: 60, ENGINES: 35 });
    const repaired = await repair(pilot);
    assert.equal(repaired.statusCode, 200, repaired.body);
    const body = await expectConforms(repaired, 'POST', '/ship/repair');
    assert.deepEqual(body.repaired.map((r) => r.type).sort(), ['ENGINES', 'HULL']);
    assert.ok(body.cost > 0);

    const nothing = await repair(pilot);
    assert.equal(nothing.statusCode, 409, nothing.body);
    assert.equal((await expectConforms(nothing, 'POST', '/ship/repair')).code, 'nothing_to_repair');
  });

  test('402 when the balance does not cover it, 403 without a receipt, 400 on a failed validation', async () => {
    const pilot = await newPilot('ShipAnswerRepairRefused');
    await wear(pilot, { HULL: 10 });
    const broke = await repair(pilot);
    assert.equal(broke.statusCode, 402, broke.body);
    const refusal = await expectConforms(broke, 'POST', '/ship/repair');
    assert.equal(refusal.credits, 0);
    assert.ok(refusal.cost > 0);

    const missing = await call(pilot, 'POST', '/ship/repair', {});
    assert.equal(missing.statusCode, 403, missing.body);
    assert.equal((await expectConforms(missing, 'POST', '/ship/repair')).code, 'docked_receipt_required');

    const invalid = await call(pilot, 'POST', '/ship/repair', { componentTypes: [] });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal((await expectConforms(invalid, 'POST', '/ship/repair')).code, 'FST_ERR_VALIDATION');
  });
});
