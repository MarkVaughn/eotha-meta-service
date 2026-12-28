// A dock a faction governs sells a Tier 5 component, the hull or any other, a change of grade at Tier 5 included, only
// to a pilot with standing 150 or better with that faction.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { app, buyBerth, call, closeApp, credits, dockedReceipt, json, newPilot, setCredits } from './helpers.js';
import { expectConforms } from './schema-conformance.js';
import { DockableKind, SecurityLevel } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';

before(async () => { await app.ready(); });
after(closeApp);

const FUNDS = 1_000_000;
const ALPHA = { controllingFactionId: 'alpha' };

const upgrade = (pilot, targetTier, receiptOverrides = {}, qualityGrade) => call(pilot, 'POST', '/ship/upgrade', {
  componentType: 'HULL',
  targetTier,
  ...(qualityGrade && { qualityGrade }),
  dockedReceipt: dockedReceipt(pilot, receiptOverrides)
});
const standing = (pilot, factionId, value) => app.prisma.playerReputation.upsert({
  where: { playerId_factionId: { playerId: pilot.id, factionId } },
  update: { standing: value },
  create: { playerId: pilot.id, factionId, standing: value }
});
const hull = async (pilot) => json(await call(pilot, 'GET', '/ship/loadout')).components.find((c) => c.type === 'HULL');
async function funded(prefix) {
  const pilot = await newPilot(prefix);
  await setCredits(pilot, FUNDS);
  return pilot;
}

async function assertRefused(pilot, res, held, hullTier = 1) {
  assert.equal(res.statusCode, 403, res.body);
  const body = await expectConforms(res, 'POST', '/ship/upgrade');
  const { error, ...rest } = body;
  assert.match(error, /standing of 150/);
  assert.deepEqual(rest, { code: 'hull_standing_too_low', factionId: 'alpha', requiredStanding: 150, standing: held });
  assert.equal(await credits(pilot), FUNDS);
  assert.equal((await hull(pilot)).tier, hullTier);
}

describe('POST /ship/upgrade to a Tier 5 hull', () => {
  test('standing 149 with the dock\'s faction is refused and nothing is charged', async () => {
    const pilot = await funded('Hull149');
    await standing(pilot, 'alpha', 149);
    await assertRefused(pilot, await upgrade(pilot, 5, ALPHA), 149);
  });

  test('standing 150 buys it', async () => {
    const pilot = await funded('Hull150');
    await standing(pilot, 'alpha', 150);
    const res = await upgrade(pilot, 5, ALPHA);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await hull(pilot)).tier, 5);
  });

  test('only the standing with the governing faction counts, and none on record is 0', async () => {
    const pilot = await funded('HullOther');
    await standing(pilot, 'beta', 800);
    await assertRefused(pilot, await upgrade(pilot, 5, ALPHA), 0);
  });

  test('a Tier 4 hull asks for no standing, and the step from it to Tier 5 does', async () => {
    const pilot = await funded('HullFromFour');
    const four = await upgrade(pilot, 4, ALPHA);
    assert.equal(four.statusCode, 200, four.body);
    await setCredits(pilot, FUNDS);
    await assertRefused(pilot, await upgrade(pilot, 5, ALPHA), 0, 4);
  });

  test('a dock without a faction asks for no standing', async () => {
    const pilot = await funded('HullFree');
    await standing(pilot, 'alpha', -300);
    const res = await upgrade(pilot, 5);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await hull(pilot)).tier, 5);
  });

  test('the guild shipyard asks for no standing', async () => {
    const pilot = await funded('HullYard');
    const stationId = randomUUID();
    assert.equal((await buyBerth(pilot, stationId)).statusCode, 200);
    const res = await upgrade(pilot, 5, { dockedEntityId: stationId, dockableKind: DockableKind.DOCKABLE_KIND_SHIPYARD });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await hull(pilot)).tier, 5);
  });

  test('a Hostile pilot keeps the old rules, and the black market sells no Tier 5 hull either', async () => {
    const pilot = await funded('HullHostile');
    await standing(pilot, 'alpha', -600);
    const civilian = await upgrade(pilot, 5, ALPHA);
    assert.equal(civilian.statusCode, 403, civilian.body);
    assert.equal(json(civilian).code, 'terminal_barred_hostile');
    await assertRefused(pilot, await upgrade(pilot, 5, { ...ALPHA, securityLevel: SecurityLevel.SECURITY_LEVEL_LOW }), -600);
  });

  test('a pilot who owns a Tier 5 hull repairs it below 150, but a faction\'s dock regrades it only at 150', async () => {
    const pilot = await funded('HullOwned');
    const bought = await upgrade(pilot, 5, {}, 'CHEAP');
    assert.equal(bought.statusCode, 200, bought.body);
    await standing(pilot, 'alpha', 0);
    const ship = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
    await app.prisma.shipComponentRecord.updateMany({ where: { spaceshipId: ship.id, type: 'HULL' }, data: { healthPct: 60 } });

    const repaired = await call(pilot, 'POST', '/ship/repair', { componentTypes: ['HULL'], dockedReceipt: dockedReceipt(pilot, ALPHA) });
    assert.equal(repaired.statusCode, 200, repaired.body);

    await setCredits(pilot, FUNDS);
    await assertRefused(pilot, await upgrade(pilot, 5, ALPHA, 'BASIC'), 0, 5);
    assert.equal((await hull(pilot)).quality, 'CHEAP');

    const independent = await upgrade(pilot, 5, {}, 'BASIC');
    assert.equal(independent.statusCode, 200, independent.body);

    await standing(pilot, 'alpha', 150);
    await setCredits(pilot, FUNDS);
    const regraded = await upgrade(pilot, 5, ALPHA, 'ARTISAN');
    assert.equal(regraded.statusCode, 200, regraded.body);
    const { tier, quality, healthPct } = await hull(pilot);
    assert.deepEqual({ tier, quality, healthPct }, { tier: 5, quality: 'ARTISAN', healthPct: 100 });
  });
});

describe('POST /ship/upgrade to a Tier 5 part other than the hull', () => {
  const fit = (pilot, targetTier, receiptOverrides = {}, qualityGrade) => call(pilot, 'POST', '/ship/upgrade', {
    componentType: 'SHIELDS',
    targetTier,
    ...(qualityGrade && { qualityGrade }),
    dockedReceipt: dockedReceipt(pilot, receiptOverrides)
  });
  const shields = async (pilot) => json(await call(pilot, 'GET', '/ship/loadout')).components.find((c) => c.type === 'SHIELDS');

  // A part reaches Tier 5 only on a hull of Tier 4 or better; an independent dock fits that hull without standing.
  async function onTier4Hull(prefix) {
    const pilot = await funded(prefix);
    const res = await upgrade(pilot, 4);
    assert.equal(res.statusCode, 200, res.body);
    await setCredits(pilot, FUNDS);
    return pilot;
  }

  async function assertPartRefused(pilot, res, held) {
    assert.equal(res.statusCode, 403, res.body);
    const body = await expectConforms(res, 'POST', '/ship/upgrade');
    const { error, ...rest } = body;
    assert.match(error, /SHIELDS part needs a standing of 150/);
    assert.deepEqual(rest, { code: 'part_standing_too_low', factionId: 'alpha', requiredStanding: 150, standing: held, componentType: 'SHIELDS' });
    assert.equal(await credits(pilot), FUNDS);
  }

  test('standing 149 is refused in every grade and nothing is charged or fitted', async () => {
    const pilot = await onTier4Hull('Part149');
    await standing(pilot, 'alpha', 149);
    const before = await shields(pilot);
    for (const grade of ['CHEAP', 'BASIC', 'ARTISAN']) {
      await assertPartRefused(pilot, await fit(pilot, 5, ALPHA, grade), 149);
    }
    assert.deepEqual(await shields(pilot), before);
  });

  test('standing 150 buys it', async () => {
    const pilot = await onTier4Hull('Part150');
    await standing(pilot, 'alpha', 150);
    const res = await fit(pilot, 5, ALPHA);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await shields(pilot)).tier, 5);
  });

  test('the black market sells no Tier 5 part either', async () => {
    const pilot = await onTier4Hull('PartHostile');
    await standing(pilot, 'alpha', -600);
    await assertPartRefused(pilot, await fit(pilot, 5, { ...ALPHA, securityLevel: SecurityLevel.SECURITY_LEVEL_LOW }), -600);
  });

  test('Tier 4 Artisan asks for no standing, and the step from it to Tier 5 does', async () => {
    const pilot = await onTier4Hull('PartFromFour');
    const four = await fit(pilot, 4, ALPHA, 'ARTISAN');
    assert.equal(four.statusCode, 200, four.body);
    await setCredits(pilot, FUNDS);
    await assertPartRefused(pilot, await fit(pilot, 5, ALPHA, 'ARTISAN'), 0);
    assert.equal((await shields(pilot)).tier, 4);
  });

  test('a dock without a faction asks for no standing', async () => {
    const pilot = await onTier4Hull('PartFree');
    await standing(pilot, 'alpha', -300);
    const res = await fit(pilot, 5);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await shields(pilot)).tier, 5);
  });

  test('the guild shipyard asks for no standing', async () => {
    const pilot = await onTier4Hull('PartYard');
    const stationId = randomUUID();
    assert.equal((await buyBerth(pilot, stationId)).statusCode, 200);
    await setCredits(pilot, FUNDS);
    const res = await fit(pilot, 5, { dockedEntityId: stationId, dockableKind: DockableKind.DOCKABLE_KIND_SHIPYARD });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await shields(pilot)).tier, 5);
  });

  test('a faction\'s dock changes the grade of an owned Tier 5 part only at 150', async () => {
    const pilot = await onTier4Hull('PartOwned');
    const bought = await fit(pilot, 5, {}, 'CHEAP');
    assert.equal(bought.statusCode, 200, bought.body);
    await setCredits(pilot, FUNDS);
    const owned = await shields(pilot);
    await assertPartRefused(pilot, await fit(pilot, 5, ALPHA, 'BASIC'), 0);
    assert.deepEqual(await shields(pilot), owned);

    const independent = await fit(pilot, 5, {}, 'BASIC');
    assert.equal(independent.statusCode, 200, independent.body);

    await standing(pilot, 'alpha', 150);
    await setCredits(pilot, FUNDS);
    const regraded = await fit(pilot, 5, ALPHA, 'ARTISAN');
    assert.equal(regraded.statusCode, 200, regraded.body);
    const { tier, quality } = await shields(pilot);
    assert.deepEqual({ tier, quality }, { tier: 5, quality: 'ARTISAN' });
  });
});
