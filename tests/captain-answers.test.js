import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  addCrew, app, call, closeApp, dockedReceipt, json, newPilot, receiptAtOrigin, setCredits, signedOffer
} from './helpers.js';
import { expectConforms } from './schema-conformance.js';
import { DockableKind, Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import { LEVEL_XP } from '../src/config/captain.js';
import { PILOT_QUIRKS } from '../src/config/pilot-quirks.js';

// The answers of the captain and captain-retirement routes against the schemas they declare in the OpenAPI document
// (src/schemas/captain.js, src/schemas/captain-retirement.js): see tests/schema-conformance.js.

before(async () => { await app.ready(); });
after(closeApp);

const LV1 = 0;
const LV2 = LEVEL_XP[1];
const LV3 = LEVEL_XP[2];
const LV8 = LEVEL_XP[7];
const LV10 = LEVEL_XP[9];
const NEUTRAL_QUIRK = 'Q08';
const AMBITIOUS = 'Q11';
const COOL_HEADED = 'Q04';
const MIN = 60_000;

const CAPTAIN = '/game/captain';
const TRAIT = '/game/captain/trait';
const REST = '/game/captain/rest';
const RETIRED = '/game/captain/retired';
const RETIRE = '/game/captain/retire';
const DOCTRINE = '/game/captain/doctrine';
const JURY_RIG = '/game/captain/jury-rig';

// A pilot whose Captain has xp (and the level it gives) and the unlocked traits.
async function pilotWith(xp, { traits = [], prefix = 'Answers' } = {}) {
  const pilot = await newPilot(prefix);
  await call(pilot, 'GET', CAPTAIN); // creates the Captain
  const level = LEVEL_XP.filter((needed) => xp >= needed).length;
  await app.prisma.captain.update({ where: { playerId: pilot.id }, data: { xp, level, unlockedTraits: traits, missionsCompleted: 7 } });
  return pilot;
}

const retiredRows = (pilot) => app.prisma.retiredCaptain.findMany({ where: { playerId: pilot.id }, orderBy: { retiredAt: 'asc' } });
const shipOf = (pilot) => app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });

const unlock = (pilot, traitId, receipt = dockedReceipt(pilot), extra = {}) =>
  call(pilot, 'POST', TRAIT, { traitId, dockedReceipt: receipt, ...extra });
const rest = (pilot, receipt = dockedReceipt(pilot), extra = {}) => call(pilot, 'POST', REST, { dockedReceipt: receipt, ...extra });
const retire = (pilot, body = {}, receipt = dockedReceipt(pilot)) =>
  call(pilot, 'POST', RETIRE, { successorType: 'ACADEMY_RECRUIT', dockedReceipt: receipt, ...body });
const doctrine = (pilot, body, receipt = dockedReceipt(pilot)) => call(pilot, 'POST', DOCTRINE, { dockedReceipt: receipt, ...body });
const rig = (pilot, componentTypes, receipt = dockedReceipt(pilot), extra = {}) =>
  call(pilot, 'POST', JURY_RIG, { componentTypes, dockedReceipt: receipt, ...extra });

// A docking at the mercenary guild's shipyard: no berth permit covers it, so the docked gate refuses with 402.
const yardReceipt = (pilot) => dockedReceipt(pilot, { dockableKind: DockableKind.DOCKABLE_KIND_SHIPYARD, wealth: Wealth.WEALTH_THRIVING });

// Asserts the refusal's status and its error (the code of the captain routes' own refusals), and that it matches the schema.
async function refusedWith(res, method, path, status, error) {
  assert.equal(res.statusCode, status, res.body);
  assert.equal(json(res).error, error, res.body);
  return expectConforms(res, method, path);
}

// The refusals every docked route of the group gives: a receipt that is missing, not the pilot's, for another station, or at a
// dock that has locked the pilot out, and an unpaid guild berth. send(receipt, extra) calls the route with a receipt and extra body fields;
// send.withoutReceipt is a body that carries none.
async function expectDockedRefusals(pilot, path, send) {
  const missing = await call(pilot, 'POST', path, send.withoutReceipt);
  await refusedWith(missing, 'POST', path, 403, 'docked_receipt_required');
  await refusedWith(await send(dockedReceipt('another-pilot')), 'POST', path, 403, 'docked_receipt_invalid');
  await refusedWith(await send(dockedReceipt(pilot), { stationId: randomUUID() }), 'POST', path, 403, 'docked_receipt_wrong_station');

  const station = randomUUID();
  await app.prisma.stationLockout.create({ data: { playerId: pilot.id, stationId: station, tier: 3, until: new Date(Date.now() + 10 * MIN) } });
  const locked = await send(dockedReceipt(pilot, { dockedEntityId: station }));
  assert.equal(locked.statusCode, 403, locked.body);
  assert.equal(json(locked).code, 'station_locked_out');
  const lockout = await expectConforms(locked, 'POST', path);
  assert.equal(lockout.station_id, station);

  const unpaid = await send(yardReceipt(pilot));
  assert.equal(unpaid.statusCode, 402, unpaid.body);
  assert.equal(json(unpaid).code, 'berth_fee_unpaid');
  await expectConforms(unpaid, 'POST', path);
}

describe('GET /game/captain', () => {
  test('a starter captain, and a refused call without a login', async () => {
    const pilot = await newPilot('AnsCaptain');
    const res = await call(pilot, 'GET', CAPTAIN);
    assert.equal(res.statusCode, 200, res.body);
    const { captain } = await expectConforms(res, 'GET', CAPTAIN);
    assert.equal(captain.level, 1);
    assert.equal(captain.xpForNextLevel, LEVEL_XP[1]);

    const unauthorised = await app.inject({ method: 'GET', url: CAPTAIN });
    assert.equal(unauthorised.statusCode, 401);
    await expectConforms(unauthorised, 'GET', CAPTAIN);
  });

  test('a maximum-level captain with a pilot quirk, traits and no next level', async () => {
    const pilot = await pilotWith(LV10, { traits: ['H1_TRIM_THRUSTERS', 'H2_HARBOR_PILOT'] });
    const quirkId = Object.keys(PILOT_QUIRKS)[0];
    await app.prisma.captain.update({ where: { playerId: pilot.id }, data: { quirkId } });
    const res = await call(pilot, 'GET', CAPTAIN);
    assert.equal(res.statusCode, 200, res.body);
    const { captain } = await expectConforms(res, 'GET', CAPTAIN);
    assert.equal(captain.xpForNextLevel, null);
    assert.equal(captain.pilotQuirk.id, quirkId);
    assert.deepEqual(captain.unlockedTraits, ['H1_TRIM_THRUSTERS', 'H2_HARBOR_PILOT']);
  });
});

describe('POST /game/captain/trait', () => {
  test('unlocks a trait and answers with the captain, the attributes and a token', async () => {
    const pilot = await pilotWith(LV2);
    const res = await unlock(pilot, 'H1_TRIM_THRUSTERS');
    assert.equal(res.statusCode, 200, res.body);
    const body = await expectConforms(res, 'POST', TRAIT);
    assert.deepEqual(body.captain.unlockedTraits, ['H1_TRIM_THRUSTERS']);
    assert.equal(body.captain.traitPointsAvailable, 0);
  });

  test('refuses: validation, a branch without points, a trait already unlocked, no point to spend', async () => {
    const pilot = await pilotWith(LV3);
    const invalid = await call(pilot, 'POST', TRAIT, { traitId: 'H9_WARP_DRIVE', dockedReceipt: dockedReceipt(pilot) });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal(json(invalid).code, 'FST_ERR_VALIDATION');
    await expectConforms(invalid, 'POST', TRAIT);

    const branch = await refusedWith(await unlock(pilot, 'H4_MODULAR_CABINS'), 'POST', TRAIT, 400, 'prerequisite_not_met');
    assert.deepEqual([branch.requiredPointsInBranch, branch.currentPoints], [2, 0]);

    assert.equal((await unlock(pilot, 'H1_TRIM_THRUSTERS')).statusCode, 200);
    await refusedWith(await unlock(pilot, 'H1_TRIM_THRUSTERS'), 'POST', TRAIT, 409, 'trait_already_unlocked');
    assert.equal((await unlock(pilot, 'S1_LONG_BASELINE')).statusCode, 200);
    const spent = await refusedWith(await unlock(pilot, 'C1_HARD_BARGAINER'), 'POST', TRAIT, 409, 'no_trait_points');
    assert.equal(spent.traitPointsAvailable, 0);
  });

  test('refuses a missing, foreign or wrong-station receipt, a locked-out station and an unpaid guild berth', async () => {
    const pilot = await pilotWith(LV2);
    const send = (receipt, extra) => unlock(pilot, 'H1_TRIM_THRUSTERS', receipt, extra);
    send.withoutReceipt = { traitId: 'H1_TRIM_THRUSTERS' };
    await expectDockedRefusals(pilot, TRAIT, send);
  });

  test('refuses an unauthenticated call', async () => {
    const res = await app.inject({ method: 'POST', url: TRAIT, payload: { traitId: 'H1_TRIM_THRUSTERS' } });
    assert.equal(res.statusCode, 401);
    await expectConforms(res, 'POST', TRAIT);
  });
});

describe('POST /game/captain/rest', () => {
  test('a stay with a crew: the morale gains, the crew views and the docking', async () => {
    const pilot = await newPilot('AnsRest');
    await setCredits(pilot, 100);
    await addCrew(pilot, { crewClass: 'PILOT', quirkId: NEUTRAL_QUIRK, morale: 40, loyaltyAlpha: 100 });
    await addCrew(pilot, {
      name: 'Held Engineer', crewClass: 'ENGINEER', rank: 'MASTER', quirkId: COOL_HEADED, morale: 60,
      detainedUntil: new Date(Date.now() + 10 * MIN), traumaUntil: new Date(Date.now() + 10 * MIN), traumaType: 'CONCUSSION'
    });
    // Flying alpha's colors shifts the morale of a crew member loyal to alpha.
    await app.prisma.player.update({ where: { id: pilot.id }, data: { activeColorsFactionId: 'alpha' } });
    const res = await rest(pilot, dockedReceipt(pilot, { dockedAtMs: Date.now() - 20 * MIN }));
    assert.equal(res.statusCode, 200, res.body);
    const body = await expectConforms(res, 'POST', REST);
    assert.equal(body.crew.length, 2);
    assert.equal(body.cost_credits, 12);
    assert.ok(body.crew.some((member) => member.colors), 'a member shows the colors shift');
    assert.ok(body.crew.some((member) => member.detained && member.juryRig), 'the held Engineer shows its hold and overdrive');
  });

  test('a captain with no crew can stay the night', async () => {
    const pilot = await newPilot('AnsRestAlone');
    await setCredits(pilot, 100);
    const res = await rest(pilot);
    assert.equal(res.statusCode, 200, res.body);
    const body = await expectConforms(res, 'POST', REST);
    assert.deepEqual(body.crew_morale, []);
  });

  test('refuses: validation, a second stay inside the cooldown, a balance too small', async () => {
    const pilot = await newPilot('AnsRestRefused');
    await setCredits(pilot, 100);
    const invalid = await call(pilot, 'POST', REST, { stationId: 'not-a-station', dockedReceipt: dockedReceipt(pilot) });
    assert.equal(invalid.statusCode, 400, invalid.body);
    await expectConforms(invalid, 'POST', REST);

    const receipt = dockedReceipt(pilot);
    assert.equal((await rest(pilot, receipt)).statusCode, 200);
    const again = await refusedWith(await rest(pilot, receipt), 'POST', REST, 409, 'rest_cooldown');
    assert.ok(again.next_rest_at_ms > Date.now() && again.retry_after_ms > 0);

    const broke = await newPilot('AnsRestBroke');
    await setCredits(broke, 11);
    const short = await refusedWith(await rest(broke), 'POST', REST, 402, 'insufficient_credits');
    assert.deepEqual([short.cost_credits, short.credits], [12, 11]);
  });

  test('refuses a missing, foreign or wrong-station receipt, a locked-out station and an unpaid guild berth', async () => {
    const pilot = await newPilot('AnsRestDocked');
    await setCredits(pilot, 100);
    const send = (receipt, extra) => rest(pilot, receipt, extra);
    send.withoutReceipt = {};
    await expectDockedRefusals(pilot, REST, send);
  });

  test('refuses an unauthenticated call', async () => {
    const res = await app.inject({ method: 'POST', url: REST, payload: {} });
    assert.equal(res.statusCode, 401);
    await expectConforms(res, 'POST', REST);
  });
});

describe('POST /game/captain/retire and GET /game/captain/retired', () => {
  test('the Hall of Command of a pilot who has retired no one', async () => {
    const pilot = await newPilot('AnsHallEmpty');
    const res = await call(pilot, 'GET', RETIRED);
    assert.equal(res.statusCode, 200, res.body);
    const body = await expectConforms(res, 'GET', RETIRED);
    assert.deepEqual(body.retiredCaptains, []);
    assert.equal(body.doctrines.length, 6);

    const unauthorised = await app.inject({ method: 'GET', url: RETIRED });
    assert.equal(unauthorised.statusCode, 401);
    await expectConforms(unauthorised, 'GET', RETIRED);
  });

  test('an honors retirement with a doctrine, and the Hall that lists it', async () => {
    const pilot = await pilotWith(LV8, { traits: ['H1_TRIM_THRUSTERS', 'H2_HARBOR_PILOT'] });
    const res = await retire(pilot, { retirementTier: 'HONORS', legacyDoctrineId: 'LEGACY_XP_BOOST' });
    assert.equal(res.statusCode, 200, res.body);
    const body = await expectConforms(res, 'POST', RETIRE);
    assert.equal(body.doctrine.id, 'LEGACY_XP_BOOST');
    assert.deepEqual(body.activeDoctrineIds, ['LEGACY_XP_BOOST']);

    const hall = await call(pilot, 'GET', RETIRED);
    const listed = await expectConforms(hall, 'GET', RETIRED);
    assert.equal(listed.retiredCaptains.length, 1);
    assert.equal(listed.retiredCaptains[0].legacyDoctrine.active, true);
  });

  test('an honors retirement with no doctrine, and a retried request answered with the retirement it made', async () => {
    const pilot = await pilotWith(LV8);
    const receipt = dockedReceipt(pilot);
    const first = await retire(pilot, { retirementTier: 'HONORS' }, receipt);
    assert.equal(first.statusCode, 200, first.body);
    const body = await expectConforms(first, 'POST', RETIRE);
    assert.equal(body.doctrine, undefined);

    const replay = await retire(pilot, { retirementTier: 'HONORS' }, receipt);
    assert.equal(replay.statusCode, 200, replay.body);
    const replayed = await expectConforms(replay, 'POST', RETIRE);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.retiredCaptain.id, body.retiredCaptain.id);

    const hall = await expectConforms(await call(pilot, 'GET', RETIRED), 'GET', RETIRED);
    assert.equal(hall.retiredCaptains[0].legacyDoctrine, null);
  });

  test('an early discharge charges its fee', async () => {
    const pilot = await pilotWith(LV3);
    await setCredits(pilot, 5000);
    const res = await retire(pilot, { retirementTier: 'EARLY_DISCHARGE' });
    assert.equal(res.statusCode, 200, res.body);
    const body = await expectConforms(res, 'POST', RETIRE);
    assert.deepEqual([body.feeCredits, body.credits], [1000, 4000]);
  });

  test('promoting a crew member: the promoted member, the passed-over Master who resigns, and the captain view of the successor', async () => {
    const pilot = await pilotWith(LV10);
    const engineer = await addCrew(pilot, { name: 'Mara Vell', crewClass: 'ENGINEER', rank: 'MASTER', morale: 85, quirkId: COOL_HEADED });
    const ambitious = await addCrew(pilot, { crewClass: 'PILOT', rank: 'MASTER', morale: 90, quirkId: AMBITIOUS });
    const res = await retire(pilot, { successorType: 'PROMOTED_CREW', successorCrewId: engineer.id });
    assert.equal(res.statusCode, 200, res.body);
    const body = await expectConforms(res, 'POST', RETIRE);
    assert.equal(body.promoted.crewId, engineer.id);
    assert.equal(body.promoted.quirk, 'COOL_HEADED');
    assert.deepEqual(body.resigned.map((member) => member.crewId), [ambitious.id]);
    assert.equal(body.captain.innate.juryRig.slots, 2);

    const view = await expectConforms(await call(pilot, 'GET', CAPTAIN), 'GET', CAPTAIN);
    assert.equal(view.captain.originType, 'PROMOTED_CREW');
    const hall = await expectConforms(await call(pilot, 'GET', RETIRED), 'GET', RETIRED);
    assert.equal(hall.retiredCaptains[0].innate, null);
  });

  test('a promoted captain appears in the Hall with its class when it retires in turn', async () => {
    const pilot = await pilotWith(LV10);
    const pilotMember = await addCrew(pilot, { crewClass: 'PILOT', rank: 'MASTER', morale: 90, quirkId: 'Q01' });
    assert.equal((await retire(pilot, { successorType: 'PROMOTED_CREW', successorCrewId: pilotMember.id })).statusCode, 200);
    await app.prisma.captain.update({ where: { playerId: pilot.id }, data: { xp: LV10, level: 10 } });
    assert.equal((await retire(pilot)).statusCode, 200);
    const hall = await expectConforms(await call(pilot, 'GET', RETIRED), 'GET', RETIRED);
    assert.equal(hall.retiredCaptains.length, 2);
    assert.equal(hall.retiredCaptains[1].innate.crewClass, 'PILOT');
  });

  test('refuses what the request or the captain does not allow, and changes nothing', async () => {
    const pilot = await pilotWith(LV8);
    const invalid = await retire(pilot, { successorType: 'BOSS' });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal(json(invalid).code, 'FST_ERR_VALIDATION');
    await expectConforms(invalid, 'POST', RETIRE);

    await refusedWith(await retire(pilot, { successorType: 'PROMOTED_CREW' }), 'POST', RETIRE, 400, 'successor_crew_required');
    await refusedWith(await retire(pilot, { successorCrewId: randomUUID() }), 'POST', RETIRE, 400, 'successor_crew_not_allowed');
    const named = await addCrew(pilot, { crewClass: 'NAVIGATOR', rank: 'ADEPT', morale: 90 });
    await refusedWith(
      await retire(pilot, { successorType: 'PROMOTED_CREW', successorCrewId: named.id, successorName: 'Alias' }), 'POST', RETIRE, 400, 'successor_name_not_allowed'
    );
    const mismatch = await refusedWith(await retire(pilot, { retirementTier: 'MASTER' }), 'POST', RETIRE, 400, 'retirement_tier_mismatch');
    assert.deepEqual([mismatch.eligibleTier, mismatch.level], ['HONORS', 8]);
    const locked = await refusedWith(await retire(pilot, { legacyDoctrineId: 'LEGACY_XP_BOOST_II' }), 'POST', RETIRE, 400, 'doctrine_tier_locked');
    assert.equal(locked.legacyDoctrineId, 'LEGACY_XP_BOOST_II');
    await refusedWith(
      await retire(pilot, { successorType: 'PROMOTED_CREW', successorCrewId: randomUUID() }), 'POST', RETIRE, 404, 'crew_not_found'
    );

    const novice = await addCrew(pilot, { crewClass: 'CHEF', rank: 'NOVICE', morale: 100 });
    const rank = await refusedWith(
      await retire(pilot, { successorType: 'PROMOTED_CREW', successorCrewId: novice.id }), 'POST', RETIRE, 400, 'insufficient_rank_for_promotion'
    );
    assert.deepEqual([rank.rank, rank.eligibleRanks], ['NOVICE', ['ADEPT', 'MASTER']]);

    const low = await addCrew(pilot, { crewClass: 'GUNNER', rank: 'ADEPT', morale: 74 });
    const morale = await refusedWith(
      await retire(pilot, { successorType: 'PROMOTED_CREW', successorCrewId: low.id }), 'POST', RETIRE, 400, 'insufficient_morale_for_promotion'
    );
    assert.deepEqual([morale.minMorale, morale.currentMorale], [80, 74]);

    const held = await addCrew(pilot, { crewClass: 'SCIENCE', rank: 'ADEPT', morale: 90, detainedUntil: new Date(Date.now() + 10 * MIN) });
    const detained = await refusedWith(
      await retire(pilot, { successorType: 'PROMOTED_CREW', successorCrewId: held.id }), 'POST', RETIRE, 409, 'crew_detained'
    );
    assert.equal(typeof detained.detainedUntil, 'string');
    assert.equal((await retiredRows(pilot)).length, 0);
  });

  test('refuses an early discharge that is not named, has no doctrine, or is not paid for', async () => {
    const pilot = await pilotWith(LV3);
    const unnamed = await refusedWith(await retire(pilot), 'POST', RETIRE, 400, 'retirement_tier_required');
    assert.deepEqual([unnamed.retirementTier, unnamed.feeCredits, unnamed.level], ['EARLY_DISCHARGE', 1000, 3]);
    const noDoctrine = await refusedWith(
      await retire(pilot, { retirementTier: 'EARLY_DISCHARGE', legacyDoctrineId: 'LEGACY_XP_BOOST' }), 'POST', RETIRE, 400, 'doctrine_not_available'
    );
    assert.equal(noDoctrine.retirementTier, 'EARLY_DISCHARGE');
    await setCredits(pilot, 999);
    const poor = await refusedWith(await retire(pilot, { retirementTier: 'EARLY_DISCHARGE' }), 'POST', RETIRE, 402, 'insufficient_credits');
    assert.equal(poor.requiredCredits, 1000);
  });

  test('refuses while a mission is held, and a third doctrine while two are in force', async () => {
    const pilot = await pilotWith(LV8);
    const offer = signedOffer(pilot, { type: 'MISSION_TYPE_RESEARCH', required_berths: 0 });
    assert.equal((await call(pilot, 'POST', '/game/missions/accept', { offer, dockedReceipt: receiptAtOrigin(pilot, offer) })).statusCode, 200);
    await refusedWith(await retire(pilot), 'POST', RETIRE, 409, 'captain_locked_by_active_mission');

    const captain = await pilotWith(LV8);
    const retireEighth = async (legacyDoctrineId) => {
      await app.prisma.captain.update({ where: { playerId: captain.id }, data: { xp: LV8, level: 8 } });
      return retire(captain, legacyDoctrineId ? { legacyDoctrineId } : {});
    };
    assert.equal((await retireEighth('LEGACY_XP_BOOST')).statusCode, 200);
    assert.equal((await retireEighth('LEGACY_DOCKING_SPEED')).statusCode, 200);
    const full = await refusedWith(await retireEighth('LEGACY_WAGE_CUT'), 'POST', RETIRE, 409, 'doctrine_limit_reached');
    assert.equal(full.maxActiveDoctrines, 2);
    assert.deepEqual([...full.activeDoctrineIds].sort(), ['LEGACY_DOCKING_SPEED', 'LEGACY_XP_BOOST']);
  });

  test('refuses a stale receipt, and the receipt and gate refusals of every docked route', async () => {
    const pilot = await pilotWith(LV8);
    await call(pilot, 'GET', '/ship/loadout');
    const receipt = dockedReceipt(pilot);
    await app.prisma.spaceship.updateMany({ where: { playerId: pilot.id }, data: { lastCrewDockedAtMs: BigInt(receipt.dockedAtMs) + 1n } });
    await refusedWith(await retire(pilot, {}, receipt), 'POST', RETIRE, 403, 'docked_receipt_stale');

    const other = await pilotWith(LV8);
    const send = (receipt, extra) => retire(other, extra, receipt);
    send.withoutReceipt = { successorType: 'ACADEMY_RECRUIT' };
    await expectDockedRefusals(other, RETIRE, send);
  });

  test('refuses an unauthenticated call', async () => {
    const res = await app.inject({ method: 'POST', url: RETIRE, payload: { successorType: 'ACADEMY_RECRUIT' } });
    assert.equal(res.statusCode, 401);
    await expectConforms(res, 'POST', RETIRE);
  });
});

describe('POST /game/captain/doctrine', () => {
  // A pilot with one honors retirement behind them that left a doctrine slot (and the doctrine it names, if any).
  async function retiredPilot(legacyDoctrineId) {
    const pilot = await pilotWith(LV8);
    assert.equal((await retire(pilot, legacyDoctrineId ? { legacyDoctrineId } : {})).statusCode, 200);
    const [row] = await retiredRows(pilot);
    return { pilot, row };
  }

  test('chooses the doctrine of an empty slot and switches it on, then off', async () => {
    const { pilot, row } = await retiredPilot();
    const on = await doctrine(pilot, { retiredCaptainId: row.id, active: true, legacyDoctrineId: 'LEGACY_WAGE_CUT' });
    assert.equal(on.statusCode, 200, on.body);
    const body = await expectConforms(on, 'POST', DOCTRINE);
    assert.deepEqual(body.activeDoctrineIds, ['LEGACY_WAGE_CUT']);
    assert.equal(body.retiredCaptain.legacyDoctrine.id, 'LEGACY_WAGE_CUT');

    const off = await doctrine(pilot, { retiredCaptainId: row.id, active: false });
    assert.equal(off.statusCode, 200, off.body);
    assert.deepEqual((await expectConforms(off, 'POST', DOCTRINE)).activeDoctrineIds, []);
  });

  test('refuses: validation, an unknown retired captain, a tier lock, an empty or missing slot, another doctrine in the slot', async () => {
    const { pilot, row } = await retiredPilot();
    const invalid = await doctrine(pilot, { retiredCaptainId: 'x', active: true });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal(json(invalid).code, 'FST_ERR_VALIDATION');
    await expectConforms(invalid, 'POST', DOCTRINE);

    await refusedWith(await doctrine(pilot, { retiredCaptainId: randomUUID(), active: true }), 'POST', DOCTRINE, 404, 'retired_captain_not_found');
    const locked = await refusedWith(
      await doctrine(pilot, { retiredCaptainId: row.id, active: true, legacyDoctrineId: 'LEGACY_XP_BOOST_II' }), 'POST', DOCTRINE, 400, 'doctrine_tier_locked'
    );
    assert.equal(locked.legacyDoctrineId, 'LEGACY_XP_BOOST_II');
    await refusedWith(await doctrine(pilot, { retiredCaptainId: row.id, active: true }), 'POST', DOCTRINE, 409, 'no_doctrine_unlocked');

    const chosen = await retiredPilot('LEGACY_XP_BOOST');
    const taken = await refusedWith(
      await doctrine(chosen.pilot, { retiredCaptainId: chosen.row.id, active: true, legacyDoctrineId: 'LEGACY_WAGE_CUT' }), 'POST', DOCTRINE, 409, 'doctrine_already_chosen'
    );
    assert.equal(taken.legacyDoctrineId, 'LEGACY_XP_BOOST');

    const early = await pilotWith(LV3);
    await setCredits(early, 2000);
    assert.equal((await retire(early, { retirementTier: 'EARLY_DISCHARGE' })).statusCode, 200);
    const [discharged] = await retiredRows(early);
    await refusedWith(await doctrine(early, { retiredCaptainId: discharged.id, active: true }), 'POST', DOCTRINE, 409, 'no_doctrine_slot');
    const noSlot = await refusedWith(
      await doctrine(early, { retiredCaptainId: discharged.id, active: true, legacyDoctrineId: 'LEGACY_XP_BOOST' }), 'POST', DOCTRINE, 409, 'no_doctrine_slot'
    );
    assert.equal(noSlot.retirementTier, 'EARLY_DISCHARGE');
  });

  test('refuses a third doctrine while two are in force', async () => {
    const pilot = await pilotWith(LV8);
    const retireEighth = async (legacyDoctrineId) => {
      await app.prisma.captain.update({ where: { playerId: pilot.id }, data: { xp: LV8, level: 8 } });
      return retire(pilot, legacyDoctrineId ? { legacyDoctrineId } : {});
    };
    assert.equal((await retireEighth('LEGACY_XP_BOOST')).statusCode, 200);
    assert.equal((await retireEighth('LEGACY_DOCKING_SPEED')).statusCode, 200);
    assert.equal((await retireEighth()).statusCode, 200);
    const [, , third] = await retiredRows(pilot);
    const full = await refusedWith(
      await doctrine(pilot, { retiredCaptainId: third.id, active: true, legacyDoctrineId: 'LEGACY_WAGE_CUT' }), 'POST', DOCTRINE, 409, 'doctrine_limit_reached'
    );
    assert.equal(full.maxActiveDoctrines, 2);
    assert.equal(full.activeDoctrineIds.length, 2);
  });

  test('refuses a stale receipt, and the receipt and gate refusals of every docked route', async () => {
    const { pilot, row } = await retiredPilot('LEGACY_XP_BOOST');
    const stale = dockedReceipt(pilot);
    await app.prisma.spaceship.updateMany({ where: { playerId: pilot.id }, data: { lastCrewDockedAtMs: BigInt(stale.dockedAtMs) + 1n } });
    await refusedWith(await doctrine(pilot, { retiredCaptainId: row.id, active: false }, stale), 'POST', DOCTRINE, 403, 'docked_receipt_stale');

    const send = (receipt, extra) => doctrine(pilot, { retiredCaptainId: row.id, active: false, ...extra }, receipt);
    send.withoutReceipt = { retiredCaptainId: row.id, active: false };
    await expectDockedRefusals(pilot, DOCTRINE, send);
  });

  test('refuses an unauthenticated call', async () => {
    const res = await app.inject({ method: 'POST', url: DOCTRINE, payload: { retiredCaptainId: randomUUID(), active: true } });
    assert.equal(res.statusCode, 401);
    await expectConforms(res, 'POST', DOCTRINE);
  });
});

describe('POST /game/captain/jury-rig', () => {
  const setTier = async (pilot, type, tier) => app.prisma.shipComponentRecord.update({
    where: { spaceshipId_type: { spaceshipId: (await shipOf(pilot)).id, type } }, data: { tier }
  });

  // A pilot whose captain was promoted from a crew Engineer of rank.
  async function engineerCaptain(rank = 'MASTER') {
    const pilot = await pilotWith(LV10);
    const engineer = await addCrew(pilot, { crewClass: 'ENGINEER', rank, morale: 90, quirkId: NEUTRAL_QUIRK });
    const res = await retire(pilot, { successorType: 'PROMOTED_CREW', successorCrewId: engineer.id });
    assert.equal(res.statusCode, 200, res.body);
    return pilot;
  }

  test('selects two components, and clears the selection', async () => {
    const pilot = await engineerCaptain();
    const res = await rig(pilot, ['ENGINES', 'RADAR']);
    assert.equal(res.statusCode, 200, res.body);
    const body = await expectConforms(res, 'POST', JURY_RIG);
    assert.deepEqual(body.captain.innate.juryRig, { slots: 2, selectedComponentTypes: ['ENGINES', 'RADAR'] });

    const cleared = await rig(pilot, []);
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.deepEqual((await expectConforms(cleared, 'POST', JURY_RIG)).captain.innate.juryRig.selectedComponentTypes, []);
  });

  test('refuses: validation, a captain who is no Engineer, too many components, an uninstalled or a Tier 5 component', async () => {
    const pilot = await engineerCaptain();
    const invalid = await rig(pilot, ['HULL']);
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal(json(invalid).code, 'FST_ERR_VALIDATION');
    await expectConforms(invalid, 'POST', JURY_RIG);

    const starter = await pilotWith(LV1);
    await refusedWith(await rig(starter, ['RADAR']), 'POST', JURY_RIG, 409, 'captain_not_engineer');

    const adept = await engineerCaptain('ADEPT');
    const tooMany = await refusedWith(await rig(adept, ['ENGINES', 'RADAR']), 'POST', JURY_RIG, 409, 'jury_rig_slots_exceeded');
    assert.equal(tooMany.slots, 1);

    const missing = await refusedWith(await rig(pilot, ['SHIELDS']), 'POST', JURY_RIG, 409, 'COMPONENT_NOT_INSTALLED');
    assert.equal(missing.componentType, 'SHIELDS');
    await setTier(pilot, 'RADAR', 5);
    const maximum = await refusedWith(await rig(pilot, ['RADAR']), 'POST', JURY_RIG, 409, 'jury_rig_already_max_tier');
    assert.equal(maximum.componentType, 'RADAR');
  });

  test('refuses a stale receipt, and the receipt and gate refusals of every docked route', async () => {
    const pilot = await engineerCaptain();
    const stale = dockedReceipt(pilot);
    await app.prisma.spaceship.updateMany({ where: { playerId: pilot.id }, data: { lastCrewDockedAtMs: BigInt(stale.dockedAtMs) + 1n } });
    await refusedWith(await rig(pilot, ['RADAR'], stale), 'POST', JURY_RIG, 403, 'docked_receipt_stale');

    const send = (receipt, extra) => rig(pilot, ['RADAR'], receipt, extra);
    send.withoutReceipt = { componentTypes: ['RADAR'] };
    await expectDockedRefusals(pilot, JURY_RIG, send);
  });

  test('refuses an unauthenticated call', async () => {
    const res = await app.inject({ method: 'POST', url: JURY_RIG, payload: { componentTypes: [] } });
    assert.equal(res.statusCode, 401);
    await expectConforms(res, 'POST', JURY_RIG);
  });
});
