// Proves the answers of the crew routes (src/schemas/crew.js) against real ones: every route's 200, and the refusals a client
// can branch on, each checked with expectConforms (see tests/schema-conformance.js).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addCrew, app, call, closeApp, dockedReceipt, newPilot, pinCrewBoard, receiptAtOrigin, setCredits, signedOffer } from './helpers.js';
import { SHORE_LEAVE_COOLDOWN_MS } from '../src/config/crew.js';
import { expectConforms } from './schema-conformance.js';
import { DockableKind } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import { generateCrewBoard } from '../src/lib/crew-generator.js';

const BOARD_NOW = pinCrewBoard();

before(async () => {
  await app.ready();
});
after(closeApp);

const MIN = 60_000;
// A quirk with no effect on anything the tests measure.
const NEUTRAL = 'Q08';

const stationAt = (i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
// The first station whose board now satisfies matches(candidates), with that board.
function findStation(matches, from = 0) {
  for (let i = from; i < from + 20_000; i++) {
    const { candidates } = generateCrewBoard(stationAt(i), BOARD_NOW);
    if (matches(candidates)) return { stationId: stationAt(i), candidates };
  }
  throw new Error('no station with a suitable board');
}
const novice = (candidates) => candidates.filter((c) => c.rank === 'NOVICE');
const withNovice = (candidates) => novice(candidates).length > 0;

const board = (pilot, stationId, controllingFactionId = '') =>
  call(pilot, 'POST', '/game/crew/board', { dockedReceipt: dockedReceipt(pilot, { dockedEntityId: stationId, controllingFactionId }) });
const hire = (pilot, stationId, candidateId, controllingFactionId = '') =>
  call(pilot, 'POST', '/game/crew/hire', { candidateId, dockedReceipt: dockedReceipt(pilot, { dockedEntityId: stationId, controllingFactionId }) });
const crewAction = (action) => (pilot, crewId, body = {}) =>
  call(pilot, 'POST', `/game/crew/${action}`, { crewId, dockedReceipt: dockedReceipt(pilot), ...body });
const dismiss = crewAction('dismiss');
const standby = crewAction('standby');
const activate = crewAction('activate');
const promote = crewAction('promote');
const treat = crewAction('treat-trauma');
const juryRig = (pilot, crewId, componentTypes) => crewAction('jury-rig')(pilot, crewId, { componentTypes });
const shoreLeave = (pilot, receipt, body = {}) => call(pilot, 'POST', '/game/crew/shore-leave', { dockedReceipt: receipt, ...body });
const payArrears = (pilot, body = {}) => call(pilot, 'POST', '/game/crew/pay-arrears', body);

const setComponent = async (pilot, type, tier) => {
  const ship = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
  await app.prisma.shipComponentRecord.update({ where: { spaceshipId_type: { spaceshipId: ship.id, type } }, data: { tier } });
};
const setPassengers = async (pilot, passengersAboard) => {
  await call(pilot, 'GET', '/ship/loadout'); // creates the ship row
  await app.prisma.spaceship.updateMany({ where: { playerId: pilot.id }, data: { passengersAboard } });
};
// Accepts a research mission, so the pilot holds an outstanding mission (leaving crew then costs morale).
async function holdMission(pilot) {
  const offer = signedOffer(pilot, { type: 'MISSION_TYPE_RESEARCH', required_berths: 0 });
  const accepted = await call(pilot, 'POST', '/game/missions/accept', { offer, dockedReceipt: receiptAtOrigin(pilot, offer) });
  assert.equal(accepted.statusCode, 200, accepted.body);
}
const lockOut = (pilot, stationId) =>
  app.prisma.stationLockout.create({ data: { playerId: pilot.id, stationId, tier: 3, until: new Date(Date.now() + 30 * MIN) } });

// The answer, proven against the schema, after checking its status.
async function expectAnswer(res, status, method, path) {
  assert.equal(res.statusCode, status, res.body);
  return expectConforms(res, method, path);
}

describe('GET /game/crew', () => {
  test('an empty roster', async () => {
    const pilot = await newPilot('AnsRosterEmpty');
    const body = await expectAnswer(await call(pilot, 'GET', '/game/crew'), 200, 'GET', '/game/crew');
    assert.deepEqual([body.active, body.standby, body.berth.averageTension], [[], [], null]);
    assert.equal(body.limits.maxStandbyCrew, 2);
  });

  test('a roster with an Engineer under colors, a detained Chef and a Doctor on standby', async () => {
    const pilot = await newPilot('AnsRoster');
    await addCrew(pilot, {
      crewClass: 'ENGINEER', rank: 'ADEPT', wageShareBp: 800, quirkId: NEUTRAL, juryRigComponentTypes: ['RADAR'], loyaltyAlpha: 90,
      traumaUntil: new Date(Date.now() + 30 * MIN), traumaType: 'CONCUSSION'
    });
    await addCrew(pilot, { crewClass: 'CHEF', quirkId: NEUTRAL, detainedUntil: new Date(Date.now() + 30 * MIN) });
    await addCrew(pilot, { crewClass: 'DOCTOR', rank: 'MASTER', wageShareBp: 1200, quirkId: NEUTRAL, status: 'STANDBY', spaceshipId: null });
    await app.prisma.player.update({ where: { id: pilot.id }, data: { activeColorsFactionId: 'alpha' } });
    const body = await expectAnswer(await call(pilot, 'GET', '/game/crew'), 200, 'GET', '/game/crew');
    assert.equal(body.active.length, 2);
    assert.equal(body.standby.length, 1);
    const engineer = body.active.find((m) => m.crewClass === 'ENGINEER');
    assert.deepEqual(engineer.juryRig.selectedComponentTypes, ['RADAR']);
    assert.equal(engineer.traumaType, 'CONCUSSION');
    assert.equal(typeof engineer.traumaUntil, 'string');
    assert.equal(engineer.colors.moraleShift, 10);
    assert.equal(engineer.effectiveMorale, 85);
    assert.equal(engineer.promotion.toRank, 'MASTER');
    assert.equal(body.active.find((m) => m.crewClass === 'CHEF').detained, true);
    assert.equal(body.standby[0].promotion, null);
  });

  test('an anonymous caller is refused with 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/game/crew' });
    await expectAnswer(res, 401, 'GET', '/game/crew');
  });
});

describe('POST /game/crew/board', () => {
  test('an independent station: four candidates and no governing faction', async () => {
    const { stationId } = findStation((c) => c.some((x) => x.rank === 'MASTER'));
    const pilot = await newPilot('AnsBoardFree');
    const body = await expectAnswer(await board(pilot, stationId), 200, 'POST', '/game/crew/board');
    assert.equal(body.stationFactionId, null);
    assert.equal(body.candidates.length, 4);
    assert.equal(body.stationId, stationId);
  });

  test('a faction station shows why a candidate cannot be hired', async () => {
    const { stationId } = findStation((c) => c.some((x) => x.rank === 'MASTER') && c.some((x) => x.crewClass === 'ENGINEER' && x.rank !== 'MASTER'));
    const pilot = await newPilot('AnsBoardReasons');
    await addCrew(pilot, { crewClass: 'ENGINEER', quirkId: NEUTRAL });
    const body = await expectAnswer(await board(pilot, stationId, 'alpha'), 200, 'POST', '/game/crew/board');
    assert.equal(body.stationFactionId, 'alpha');
    const codes = new Set(body.candidates.flatMap((c) => c.unavailableReasons.map((r) => r.code)));
    for (const code of ['INSUFFICIENT_FACTION_REP', 'INSUFFICIENT_CREDITS', 'CLASS_ALREADY_ACTIVE', 'HULL_CREW_CAP_REACHED']) {
      assert.ok(codes.has(code), code);
    }
  });

  test('a ship with no free berth shows INSUFFICIENT_FREE_BERTHS', async () => {
    const { stationId } = findStation(withNovice);
    const pilot = await newPilot('AnsBoardBerths');
    await setPassengers(pilot, 3);
    const body = await expectAnswer(await board(pilot, stationId), 200, 'POST', '/game/crew/board');
    const reason = body.candidates.flatMap((c) => c.unavailableReasons).find((r) => r.code === 'INSUFFICIENT_FREE_BERTHS');
    assert.equal(reason.freeBerths, 0);
  });
});

describe('POST /game/crew/hire', () => {
  test('hires a candidate and answers the crew member, the docking, the berth and the token', async () => {
    const { stationId, candidates } = findStation(withNovice);
    const pilot = await newPilot('AnsHire');
    await setCredits(pilot, 5_000);
    const body = await expectAnswer(await hire(pilot, stationId, novice(candidates)[0].candidateId), 200, 'POST', '/game/crew/hire');
    assert.equal(body.docking.applied, true);
    assert.equal(body.crew.status, 'ACTIVE');
    assert.equal(body.ship_attributes.crew_aboard, 1);
  });

  test('402 insufficient_credits carries the bonus and the reasons', async () => {
    const { stationId, candidates } = findStation(withNovice);
    const pilot = await newPilot('AnsHirePoor');
    const body = await expectAnswer(await hire(pilot, stationId, novice(candidates)[0].candidateId), 402, 'POST', '/game/crew/hire');
    assert.equal(body.error, 'insufficient_credits');
    assert.ok(body.requiredCredits > 0);
    assert.equal(body.currentCredits, 0);
    assert.deepEqual(body.unavailableReasons.map((r) => r.code), ['INSUFFICIENT_CREDITS']);
  });

  test('403 insufficient_faction_rep carries the standing', async () => {
    const { stationId, candidates } = findStation((c) => c.some((x) => x.rank === 'MASTER'));
    const pilot = await newPilot('AnsHireRep');
    await setCredits(pilot, 10_000);
    const master = candidates.find((c) => c.rank === 'MASTER');
    const body = await expectAnswer(await hire(pilot, stationId, master.candidateId, 'alpha'), 403, 'POST', '/game/crew/hire');
    assert.deepEqual([body.error, body.factionId, body.requiredScore, body.currentScore], ['insufficient_faction_rep', 'alpha', 450, 0]);
  });

  test('404 candidate_not_found', async () => {
    const pilot = await newPilot('AnsHireUnknown');
    await setCredits(pilot, 5_000);
    const body = await expectAnswer(await hire(pilot, randomUUID(), 'cand-0-deadbeef'), 404, 'POST', '/game/crew/hire');
    assert.equal(body.error, 'candidate_not_found');
  });

  test('409 candidate_already_hired', async () => {
    const { stationId, candidates } = findStation(withNovice);
    const pilot = await newPilot('AnsHireTwice');
    await setCredits(pilot, 10_000);
    const { candidateId } = novice(candidates)[0];
    assert.equal((await hire(pilot, stationId, candidateId)).statusCode, 200);
    const body = await expectAnswer(await hire(pilot, stationId, candidateId), 409, 'POST', '/game/crew/hire');
    assert.equal(body.error, 'candidate_already_hired');
  });

  test('409 class_already_active carries the class and the reasons', async () => {
    const { stationId, candidates } = findStation(withNovice);
    const candidate = novice(candidates)[0];
    const pilot = await newPilot('AnsHireClass');
    await setCredits(pilot, 5_000);
    await addCrew(pilot, { crewClass: candidate.crewClass, quirkId: NEUTRAL });
    await setComponent(pilot, 'HULL', 2);
    const body = await expectAnswer(await hire(pilot, stationId, candidate.candidateId), 409, 'POST', '/game/crew/hire');
    assert.equal(body.error, 'class_already_active');
    assert.equal(body.crewClass, candidate.crewClass);
  });

  test('400 hull_crew_cap_reached carries the limit', async () => {
    const { stationId, candidates } = findStation(withNovice);
    const pilot = await newPilot('AnsHireCap');
    await setCredits(pilot, 5_000);
    await addCrew(pilot, { crewClass: 'CHEF', quirkId: NEUTRAL });
    const body = await expectAnswer(await hire(pilot, stationId, novice(candidates)[0].candidateId), 400, 'POST', '/game/crew/hire');
    assert.deepEqual([body.error, body.maxCrew, body.activeCrew], ['hull_crew_cap_reached', 1, 1]);
  });

  test('400 insufficient_free_berths', async () => {
    const { stationId, candidates } = findStation(withNovice);
    const pilot = await newPilot('AnsHireBerths');
    await setCredits(pilot, 5_000);
    await setPassengers(pilot, 3);
    const body = await expectAnswer(await hire(pilot, stationId, novice(candidates)[0].candidateId), 400, 'POST', '/game/crew/hire');
    assert.deepEqual([body.error, body.freeBerths], ['insufficient_free_berths', 0]);
  });
});

describe('POST /game/crew/dismiss', () => {
  test('lets a crew member go', async () => {
    const pilot = await newPilot('AnsDismiss');
    const member = await addCrew(pilot);
    const body = await expectAnswer(await dismiss(pilot, member.id), 200, 'POST', '/game/crew/dismiss');
    assert.equal(body.dismissed, member.id);
    assert.equal(body.crew_morale, undefined);
  });

  test('while the pilot holds a mission the crew aboard lose morale', async () => {
    const pilot = await newPilot('AnsDismissMission');
    await setCredits(pilot, 500);
    const leaver = await addCrew(pilot, { crewClass: 'CHEF', morale: 60, quirkId: NEUTRAL });
    await addCrew(pilot, { crewClass: 'PILOT', morale: 60, quirkId: NEUTRAL });
    await holdMission(pilot);
    const body = await expectAnswer(await dismiss(pilot, leaver.id), 200, 'POST', '/game/crew/dismiss');
    assert.ok(body.crew_morale.length > 0);
    assert.ok(body.crew_morale.every((effect) => effect.moraleLoss > 0));
  });

  test('404 crew_not_found', async () => {
    const pilot = await newPilot('AnsDismissUnknown');
    const body = await expectAnswer(await dismiss(pilot, randomUUID()), 404, 'POST', '/game/crew/dismiss');
    assert.equal(body.error, 'crew_not_found');
  });

  test('409 crew_detained carries the end of the hold', async () => {
    const pilot = await newPilot('AnsDismissHeld');
    const held = await addCrew(pilot, { detainedUntil: new Date(Date.now() + 30 * MIN) });
    const body = await expectAnswer(await dismiss(pilot, held.id), 409, 'POST', '/game/crew/dismiss');
    assert.equal(body.error, 'crew_detained');
    assert.equal(typeof body.detainedUntil, 'string');
  });
});

describe('POST /game/crew/standby', () => {
  test('moves a crew member to Harbor Standby for the fee', async () => {
    const pilot = await newPilot('AnsStandby');
    await setCredits(pilot, 200);
    const member = await addCrew(pilot);
    const body = await expectAnswer(await standby(pilot, member.id), 200, 'POST', '/game/crew/standby');
    assert.deepEqual([body.credits, body.feeCredits, body.crew.status], [150, 50, 'STANDBY']);
  });

  test('while the pilot holds a mission the crew lose morale', async () => {
    const pilot = await newPilot('AnsStandbyMission');
    await setCredits(pilot, 500);
    const leaver = await addCrew(pilot, { crewClass: 'CHEF', morale: 60, quirkId: NEUTRAL });
    await addCrew(pilot, { crewClass: 'PILOT', morale: 60, quirkId: NEUTRAL });
    await holdMission(pilot);
    const body = await expectAnswer(await standby(pilot, leaver.id), 200, 'POST', '/game/crew/standby');
    assert.ok(body.crew_morale.length > 0);
  });

  test('402 insufficient_credits carries the fee', async () => {
    const pilot = await newPilot('AnsStandbyPoor');
    await setCredits(pilot, 49);
    const member = await addCrew(pilot);
    const body = await expectAnswer(await standby(pilot, member.id), 402, 'POST', '/game/crew/standby');
    assert.deepEqual([body.error, body.requiredCredits], ['insufficient_credits', 50]);
  });

  test('404 crew_not_found', async () => {
    const pilot = await newPilot('AnsStandbyUnknown');
    const body = await expectAnswer(await standby(pilot, randomUUID()), 404, 'POST', '/game/crew/standby');
    assert.equal(body.error, 'crew_not_found');
  });

  test('409 crew_not_active, crew_detained and standby_full', async () => {
    const pilot = await newPilot('AnsStandbyRefused');
    await setCredits(pilot, 1_000);
    const parked = await addCrew(pilot, { status: 'STANDBY', spaceshipId: null });
    const notAboard = await expectAnswer(await standby(pilot, parked.id), 409, 'POST', '/game/crew/standby');
    assert.equal(notAboard.error, 'crew_not_active');

    const held = await addCrew(pilot, { crewClass: 'DOCTOR', detainedUntil: new Date(Date.now() + 30 * MIN) });
    const detained = await expectAnswer(await standby(pilot, held.id), 409, 'POST', '/game/crew/standby');
    assert.equal(detained.error, 'crew_detained');
    assert.equal(typeof detained.detainedUntil, 'string');

    await addCrew(pilot, { crewClass: 'GUNNER', status: 'STANDBY', spaceshipId: null });
    const aboard = await addCrew(pilot, { crewClass: 'PILOT' });
    const full = await expectAnswer(await standby(pilot, aboard.id), 409, 'POST', '/game/crew/standby');
    assert.deepEqual([full.error, full.maxStandbyCrew], ['standby_full', 2]);
  });
});

describe('POST /game/crew/activate', () => {
  test('brings a crew member back aboard', async () => {
    const pilot = await newPilot('AnsActivate');
    const parked = await addCrew(pilot, { status: 'STANDBY', spaceshipId: null });
    const body = await expectAnswer(await activate(pilot, parked.id), 200, 'POST', '/game/crew/activate');
    assert.equal(body.crew.status, 'ACTIVE');
    assert.equal(body.docking.applied, true);
  });

  test('404 crew_not_found', async () => {
    const pilot = await newPilot('AnsActivateUnknown');
    const body = await expectAnswer(await activate(pilot, randomUUID()), 404, 'POST', '/game/crew/activate');
    assert.equal(body.error, 'crew_not_found');
  });

  test('409 crew_not_on_standby, crew_resigned and class_already_active', async () => {
    const pilot = await newPilot('AnsActivateRefused');
    const aboard = await addCrew(pilot, { crewClass: 'CHEF' });
    const notParked = await expectAnswer(await activate(pilot, aboard.id), 409, 'POST', '/game/crew/activate');
    assert.equal(notParked.error, 'crew_not_on_standby');

    const resigned = await addCrew(pilot, { crewClass: 'DOCTOR', morale: 0, status: 'STANDBY', spaceshipId: null });
    const gone = await expectAnswer(await activate(pilot, resigned.id), 409, 'POST', '/game/crew/activate');
    assert.equal(gone.error, 'crew_resigned');

    const second = await addCrew(pilot, { crewClass: 'CHEF', status: 'STANDBY', spaceshipId: null });
    await setComponent(pilot, 'HULL', 2);
    const sameClass = await expectAnswer(await activate(pilot, second.id), 409, 'POST', '/game/crew/activate');
    assert.equal(sameClass.error, 'class_already_active');
    assert.equal(sameClass.crewClass, 'CHEF');
  });

  test('400 hull_crew_cap_reached and insufficient_free_berths', async () => {
    const capped = await newPilot('AnsActivateCap');
    const parked = await addCrew(capped, { crewClass: 'DOCTOR', status: 'STANDBY', spaceshipId: null });
    await addCrew(capped, { crewClass: 'GUNNER' });
    const cap = await expectAnswer(await activate(capped, parked.id), 400, 'POST', '/game/crew/activate');
    assert.deepEqual([cap.error, cap.maxCrew, cap.activeCrew], ['hull_crew_cap_reached', 1, 1]);

    const full = await newPilot('AnsActivateBerths');
    const other = await addCrew(full, { crewClass: 'DOCTOR', status: 'STANDBY', spaceshipId: null });
    await setPassengers(full, 3);
    const berths = await expectAnswer(await activate(full, other.id), 400, 'POST', '/game/crew/activate');
    assert.deepEqual([berths.error, berths.freeBerths], ['insufficient_free_berths', 0]);
  });
});

describe('POST /game/crew/jury-rig', () => {
  const engineer = (pilot, extra = {}) => addCrew(pilot, {
    crewClass: 'ENGINEER', rank: 'MASTER', wageShareBp: 1200, quirkId: NEUTRAL, morale: 75, ...extra
  });

  test('sets the Engineer\'s overdrive', async () => {
    const pilot = await newPilot('AnsRig');
    const member = await engineer(pilot);
    const body = await expectAnswer(await juryRig(pilot, member.id, ['ENGINES', 'RADAR']), 200, 'POST', '/game/crew/jury-rig');
    assert.deepEqual(body.crew.juryRig.selectedComponentTypes, ['ENGINES', 'RADAR']);
    assert.equal(body.crew.juryRig.active, true);
    assert.equal(body.docking.applied, true);
  });

  test('404 crew_not_found', async () => {
    const pilot = await newPilot('AnsRigUnknown');
    const body = await expectAnswer(await juryRig(pilot, randomUUID(), ['ENGINES']), 404, 'POST', '/game/crew/jury-rig');
    assert.equal(body.error, 'crew_not_found');
  });

  test('409 crew_not_engineer, crew_not_active, jury_rig_slots_exceeded, COMPONENT_NOT_INSTALLED and jury_rig_already_max_tier', async () => {
    const pilot = await newPilot('AnsRigRefused');
    const chef = await addCrew(pilot, { crewClass: 'CHEF', quirkId: NEUTRAL });
    const notEngineer = await expectAnswer(await juryRig(pilot, chef.id, ['ENGINES']), 409, 'POST', '/game/crew/jury-rig');
    assert.equal(notEngineer.error, 'crew_not_engineer');

    const parked = await engineer(pilot, { status: 'STANDBY', spaceshipId: null });
    const notAboard = await expectAnswer(await juryRig(pilot, parked.id, ['ENGINES']), 409, 'POST', '/game/crew/jury-rig');
    assert.equal(notAboard.error, 'crew_not_active');

    const junior = await newPilot('AnsRigNovice');
    const rookie = await engineer(junior, { rank: 'NOVICE', wageShareBp: 500 });
    const slots = await expectAnswer(await juryRig(junior, rookie.id, ['ENGINES']), 409, 'POST', '/game/crew/jury-rig');
    assert.deepEqual([slots.error, slots.slots], ['jury_rig_slots_exceeded', 0]);

    const master = await newPilot('AnsRigMaster');
    const chief = await engineer(master);
    const missing = await expectAnswer(await juryRig(master, chief.id, ['SHIELDS']), 409, 'POST', '/game/crew/jury-rig');
    assert.deepEqual([missing.error, missing.componentType], ['COMPONENT_NOT_INSTALLED', 'SHIELDS']);
    await setComponent(master, 'ENGINES', 5);
    const top = await expectAnswer(await juryRig(master, chief.id, ['ENGINES']), 409, 'POST', '/game/crew/jury-rig');
    assert.deepEqual([top.error, top.componentType], ['jury_rig_already_max_tier', 'ENGINES']);
  });
});

describe('POST /game/crew/promote', () => {
  test('trains a crew member into the next rank', async () => {
    const pilot = await newPilot('AnsPromote');
    await setCredits(pilot, 5_000);
    const member = await addCrew(pilot, { quirkId: NEUTRAL, seniorityXp: 1_500 });
    const body = await expectAnswer(await promote(pilot, member.id), 200, 'POST', '/game/crew/promote');
    assert.deepEqual([body.crew.rank, body.feeCredits, body.credits], ['ADEPT', 800, 4_200]);
  });

  test('404 crew_not_found', async () => {
    const pilot = await newPilot('AnsPromoteUnknown');
    const body = await expectAnswer(await promote(pilot, randomUUID()), 404, 'POST', '/game/crew/promote');
    assert.equal(body.error, 'crew_not_found');
  });

  test('402 insufficient_credits carries the fee', async () => {
    const pilot = await newPilot('AnsPromotePoor');
    await setCredits(pilot, 100);
    const member = await addCrew(pilot, { quirkId: NEUTRAL, seniorityXp: 1_500 });
    const body = await expectAnswer(await promote(pilot, member.id), 402, 'POST', '/game/crew/promote');
    assert.deepEqual([body.error, body.requiredCredits], ['insufficient_credits', 800]);
  });

  test('409 station_has_no_academy', async () => {
    const pilot = await newPilot('AnsPromoteNoAcademy');
    const member = await addCrew(pilot, { quirkId: NEUTRAL, seniorityXp: 1_500 });
    const noAcademy = { dockedReceipt: dockedReceipt(pilot, { stationRooms: [1, 4] }) };
    const body = await expectAnswer(await promote(pilot, member.id, noAcademy), 409, 'POST', '/game/crew/promote');
    assert.equal(body.error, 'station_has_no_academy');
  });

  test('409 already_master, insufficient_seniority_xp and crew_refuses_promotion', async () => {
    const pilot = await newPilot('AnsPromoteRefused');
    await setCredits(pilot, 5_000);
    const master = await addCrew(pilot, { crewClass: 'CHEF', rank: 'MASTER', wageShareBp: 1200, quirkId: NEUTRAL });
    const top = await expectAnswer(await promote(pilot, master.id), 409, 'POST', '/game/crew/promote');
    assert.equal(top.error, 'already_master');

    const green = await addCrew(pilot, { crewClass: 'DOCTOR', quirkId: NEUTRAL, seniorityXp: 10 });
    const short = await expectAnswer(await promote(pilot, green.id), 409, 'POST', '/game/crew/promote');
    assert.deepEqual([short.error, short.requiredXp, short.seniorityXp], ['insufficient_seniority_xp', 1_500, 10]);

    const sullen = await addCrew(pilot, { crewClass: 'GUNNER', quirkId: NEUTRAL, morale: 10, seniorityXp: 1_500 });
    const mutinous = await expectAnswer(await promote(pilot, sullen.id), 409, 'POST', '/game/crew/promote');
    assert.deepEqual([mutinous.error, mutinous.morale], ['crew_refuses_promotion', 10]);
  });
});

describe('POST /game/crew/treat-trauma', () => {
  const hurt = (extra = {}) => ({
    crewClass: 'ENGINEER', quirkId: NEUTRAL, morale: 30, traumaUntil: new Date(Date.now() + 30 * MIN), traumaType: 'CONCUSSION', ...extra
  });

  test('clears the trauma for the fee', async () => {
    const pilot = await newPilot('AnsTreat');
    await setCredits(pilot, 1_000);
    const patient = await addCrew(pilot, hurt());
    const body = await expectAnswer(await treat(pilot, patient.id), 200, 'POST', '/game/crew/treat-trauma');
    assert.deepEqual([body.feeCredits, body.credits, body.crew.traumaUntil, body.crew.traumaType, body.crew.morale], [250, 750, null, null, 50]);
  });

  test('404 crew_not_found', async () => {
    const pilot = await newPilot('AnsTreatUnknown');
    const body = await expectAnswer(await treat(pilot, randomUUID()), 404, 'POST', '/game/crew/treat-trauma');
    assert.equal(body.error, 'crew_not_found');
  });

  test('402 insufficient_credits carries the fee', async () => {
    const pilot = await newPilot('AnsTreatPoor');
    await setCredits(pilot, 100);
    const patient = await addCrew(pilot, hurt());
    const body = await expectAnswer(await treat(pilot, patient.id), 402, 'POST', '/game/crew/treat-trauma');
    assert.deepEqual([body.error, body.requiredCredits], ['insufficient_credits', 250]);
  });

  test('409 station_has_no_infirmary, crew_not_active and crew_not_traumatized', async () => {
    const pilot = await newPilot('AnsTreatRefused');
    await setCredits(pilot, 1_000);
    const patient = await addCrew(pilot, hurt());
    const mine = dockedReceipt(pilot, { dockableKind: DockableKind.DOCKABLE_KIND_MINING });
    const noInfirmary = await expectAnswer(await treat(pilot, patient.id, { dockedReceipt: mine }), 409, 'POST', '/game/crew/treat-trauma');
    assert.equal(noInfirmary.error, 'station_has_no_infirmary');

    const parked = await addCrew(pilot, hurt({ crewClass: 'DOCTOR', status: 'STANDBY', spaceshipId: null }));
    const notAboard = await expectAnswer(await treat(pilot, parked.id), 409, 'POST', '/game/crew/treat-trauma');
    assert.equal(notAboard.error, 'crew_not_active');

    const healthy = await newPilot('AnsTreatHealthy');
    const fit = await addCrew(healthy, { quirkId: NEUTRAL });
    const notHurt = await expectAnswer(await treat(healthy, fit.id), 409, 'POST', '/game/crew/treat-trauma');
    assert.equal(notHurt.error, 'crew_not_traumatized');
  });
});

describe('POST /game/crew/shore-leave', () => {
  test('applies the dock to the crew, and a repeat of the same receipt applies nothing', async () => {
    const pilot = await newPilot('AnsLeave');
    await addCrew(pilot, { crewClass: 'PILOT', rank: 'ADEPT', wageShareBp: 800, morale: 42, quirkId: NEUTRAL });
    const receipt = dockedReceipt(pilot);
    const first = await expectAnswer(await shoreLeave(pilot, receipt), 200, 'POST', '/game/crew/shore-leave');
    assert.equal(first.docking.applied, true);
    assert.equal(first.docking.recovery, true);
    assert.equal(first.crew.length, 1);
    const again = await expectAnswer(await shoreLeave(pilot, receipt), 200, 'POST', '/game/crew/shore-leave');
    assert.deepEqual(again.docking, { applied: false, nextLeaveAtMs: receipt.dockedAtMs + SHORE_LEAVE_COOLDOWN_MS, leaveRefused: 'same_docking' });
  });

  test('a resigned crew member leaves, or is rescued for twice their arrears', async () => {
    const leaving = await newPilot('AnsLeaveResigned');
    await addCrew(leaving, { morale: 0, quirkId: NEUTRAL });
    const gone = await expectAnswer(await shoreLeave(leaving, dockedReceipt(leaving)), 200, 'POST', '/game/crew/shore-leave');
    assert.deepEqual(gone.crew, []);
    assert.equal(gone.docking.departed.length, 1);
    assert.equal(gone.docking.effects[0].departed, true);

    const rescued = await newPilot('AnsLeaveRescued');
    await setCredits(rescued, 1_000);
    await addCrew(rescued, { morale: 0, unpaidArrearsCredits: 100, quirkId: NEUTRAL });
    const saved = await expectAnswer(await shoreLeave(rescued, dockedReceipt(rescued), { payResignedArrears: true }), 200, 'POST', '/game/crew/shore-leave');
    assert.equal(saved.crew.length, 1);
    assert.equal(saved.docking.effects[0].rescueCredits, 200);
    assert.equal(saved.credits, 800);
  });
});

describe('POST /game/crew/pay-arrears', () => {
  test('pays the crew aboard and lists the resignations it skipped', async () => {
    const pilot = await newPilot('AnsArrears');
    await setCredits(pilot, 1_000);
    const working = await addCrew(pilot, { crewClass: 'PILOT', morale: 60, unpaidArrearsCredits: 100, quirkId: NEUTRAL });
    const resigned = await addCrew(pilot, { crewClass: 'DOCTOR', morale: 0, unpaidArrearsCredits: 100, status: 'STANDBY', spaceshipId: null, quirkId: NEUTRAL });
    const body = await expectAnswer(await payArrears(pilot), 200, 'POST', '/game/crew/pay-arrears');
    assert.deepEqual([body.paidCredits, body.credits], [100, 900]);
    assert.deepEqual(body.paid.map((p) => [p.crewId, p.paidCredits, p.morale]), [[working.id, 100, 75]]);
    assert.deepEqual(body.skipped, [{ crewId: resigned.id, reason: 'resignation_requires_new_dock' }]);
  });

  test('one crew member by id, with a receipt', async () => {
    const pilot = await newPilot('AnsArrearsOne');
    await setCredits(pilot, 1_000);
    const member = await addCrew(pilot, { morale: 60, unpaidArrearsCredits: 100, quirkId: NEUTRAL });
    const body = await expectAnswer(await payArrears(pilot, { crewId: member.id, dockedReceipt: dockedReceipt(pilot) }), 200, 'POST', '/game/crew/pay-arrears');
    assert.equal(body.paid.length, 1);
    assert.equal(body.skipped, undefined);
  });

  test('404 crew_not_found', async () => {
    const pilot = await newPilot('AnsArrearsUnknown');
    const body = await expectAnswer(await payArrears(pilot, { crewId: randomUUID() }), 404, 'POST', '/game/crew/pay-arrears');
    assert.equal(body.error, 'crew_not_found');
  });

  test('402 insufficient_credits carries the total', async () => {
    const pilot = await newPilot('AnsArrearsPoor');
    await setCredits(pilot, 99);
    const member = await addCrew(pilot, { morale: 50, unpaidArrearsCredits: 100, quirkId: NEUTRAL });
    const body = await expectAnswer(await payArrears(pilot, { crewId: member.id }), 402, 'POST', '/game/crew/pay-arrears');
    assert.deepEqual([body.error, body.requiredCredits], ['insufficient_credits', 100]);
  });

  test('409 no_arrears and resignation_requires_new_dock', async () => {
    const pilot = await newPilot('AnsArrearsRefused');
    await addCrew(pilot, { quirkId: NEUTRAL });
    const none = await expectAnswer(await payArrears(pilot), 409, 'POST', '/game/crew/pay-arrears');
    assert.equal(none.error, 'no_arrears');

    const resigned = await addCrew(pilot, { crewClass: 'DOCTOR', morale: 0, unpaidArrearsCredits: 100, status: 'STANDBY', spaceshipId: null, quirkId: NEUTRAL });
    const needsDock = await expectAnswer(await payArrears(pilot, { crewId: resigned.id }), 409, 'POST', '/game/crew/pay-arrears');
    assert.equal(needsDock.error, 'resignation_requires_new_dock');
  });
});

// The refusals every docked crew route gives, with a valid body for each (a receipt built by the caller).
const DOCKED_ROUTES = {
  board: (receipt) => ({ dockedReceipt: receipt }),
  hire: (receipt) => ({ candidateId: 'cand-0-deadbeef', dockedReceipt: receipt }),
  dismiss: (receipt) => ({ crewId: randomUUID(), dockedReceipt: receipt }),
  standby: (receipt) => ({ crewId: randomUUID(), dockedReceipt: receipt }),
  activate: (receipt) => ({ crewId: randomUUID(), dockedReceipt: receipt }),
  'jury-rig': (receipt) => ({ crewId: randomUUID(), componentTypes: ['ENGINES'], dockedReceipt: receipt }),
  promote: (receipt) => ({ crewId: randomUUID(), dockedReceipt: receipt }),
  'treat-trauma': (receipt) => ({ crewId: randomUUID(), dockedReceipt: receipt }),
  'shore-leave': (receipt) => ({ dockedReceipt: receipt }),
  'shore-pay': (receipt) => ({ dockedReceipt: receipt }),
  'pay-arrears': (receipt) => ({ dockedReceipt: receipt })
};
const routePath = (action) => `/game/crew/${action}`;
const eachRoute = async (visit) => {
  for (const [action, body] of Object.entries(DOCKED_ROUTES)) await visit(action, body);
};

describe('the refusals every docked crew route gives', () => {
  test('401 for an anonymous caller', async () => {
    await eachRoute(async (action, body) => {
      const res = await app.inject({ method: 'POST', url: routePath(action), payload: body(undefined) });
      await expectAnswer(res, 401, 'POST', routePath(action));
    });
  });

  test('400 for a body that fails validation', async () => {
    const pilot = await newPilot('AnsInvalid');
    await eachRoute(async (action) => {
      const res = await call(pilot, 'POST', routePath(action), { stationId: 'nope' });
      const body = await expectAnswer(res, 400, 'POST', routePath(action));
      assert.equal(body.code, 'FST_ERR_VALIDATION', action);
    });
  });

  test('403 docked_receipt_required without a receipt', async () => {
    const pilot = await newPilot('AnsNoReceipt');
    await eachRoute(async (action, body) => {
      // Back pay for working crew needs no receipt.
      if (action === 'pay-arrears') return;
      const res = await call(pilot, 'POST', routePath(action), body(undefined));
      const answer = await expectAnswer(res, 403, 'POST', routePath(action));
      assert.equal(answer.error, 'docked_receipt_required', action);
    });
  });

  test('403 docked_receipt_invalid for another pilot\'s receipt', async () => {
    const pilot = await newPilot('AnsForeignReceipt');
    await eachRoute(async (action, body) => {
      const res = await call(pilot, 'POST', routePath(action), body(dockedReceipt('someone-else')));
      const answer = await expectAnswer(res, 403, 'POST', routePath(action));
      assert.equal(answer.error, 'docked_receipt_invalid', action);
    });
  });

  test('403 docked_receipt_wrong_station when the receipt is for another station than stationId', async () => {
    const pilot = await newPilot('AnsWrongStation');
    await eachRoute(async (action, body) => {
      const res = await call(pilot, 'POST', routePath(action), { ...body(dockedReceipt(pilot)), stationId: randomUUID() });
      const answer = await expectAnswer(res, 403, 'POST', routePath(action));
      assert.equal(answer.error, 'docked_receipt_wrong_station', action);
    });
  });

  test('403 station_locked_out while the station has locked the pilot out', async () => {
    const pilot = await newPilot('AnsLockedOut');
    await eachRoute(async (action, body) => {
      const receipt = dockedReceipt(pilot);
      await lockOut(pilot, receipt.dockedEntityId);
      const res = await call(pilot, 'POST', routePath(action), body(receipt));
      const answer = await expectAnswer(res, 403, 'POST', routePath(action));
      assert.equal(answer.code, 'station_locked_out', action);
      assert.equal(answer.station_id, receipt.dockedEntityId);
    });
  });

  test('402 berth_fee_unpaid at the guild shipyard until the berth fee is paid', async () => {
    const pilot = await newPilot('AnsBerthUnpaid');
    await eachRoute(async (action, body) => {
      const receipt = dockedReceipt(pilot, { dockableKind: DockableKind.DOCKABLE_KIND_SHIPYARD });
      const res = await call(pilot, 'POST', routePath(action), body(receipt));
      const answer = await expectAnswer(res, 402, 'POST', routePath(action));
      assert.equal(answer.code, 'berth_fee_unpaid', action);
      assert.equal(answer.station_id, receipt.dockedEntityId);
    });
  });

  test('503 when the service has no engine claim key', async () => {
    const pilot = await newPilot('AnsNoClaimKey');
    const configured = app.claimKey;
    app.claimKey = null;
    try {
      await eachRoute(async (action, body) => {
        const res = await call(pilot, 'POST', routePath(action), body(dockedReceipt(pilot)));
        const answer = await expectAnswer(res, 503, 'POST', routePath(action));
        assert.equal(answer.error, 'CLAIM_KEY_NOT_CONFIGURED', action);
      });
    } finally {
      app.claimKey = configured;
    }
  });
});
