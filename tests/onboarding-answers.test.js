import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { addCrew, app, call, closeApp, json, newPilot } from './helpers.js';
import { expectConforms } from './schema-conformance.js';
import { MOTIVATIONS } from '../src/config/pilot-quirks.js';

// Every answer of the onboarding routes, proved against the OpenAPI document (src/schemas/onboarding.js).

after(closeApp);

const portrait = {
  gender: 'female', bodyType: 'average', age: 'adult', skin: 'olive', eyes: 'hazel',
  hair: { style: 'bob', color: 'chestnut', facial: 'none' }, accessories: ['scar'], clothes: { style: 'jumpsuit', color: 'teal' }
};
const nameBody = (overrides = {}) => ({ pilotName: 'Mae Orlov', gender: 'female', portrait, ...overrides });
const post = (pilot, path, payload) => call(pilot, 'POST', `/game/onboarding/${path}`, payload);

// A pilot named through the route, with the onboarding that answered.
async function named(prefix) {
  const pilot = await newPilot(prefix);
  const res = await post(pilot, 'pilot', nameBody());
  assert.equal(res.statusCode, 200, res.body);
  return { pilot, onboarding: json(res).onboarding };
}

// A named pilot through the story to the first starter mission.
async function begun(prefix) {
  const { pilot, onboarding } = await named(prefix);
  const stanced = await post(pilot, 'stance', { stance: onboarding.stanceOptions[0] });
  assert.equal(stanced.statusCode, 200, stanced.body);
  const chosen = await post(pilot, 'motivation', { motivation: json(stanced).onboarding.offeredMotivations[0] });
  assert.equal(chosen.statusCode, 200, chosen.body);
  const started = await post(pilot, 'advance', { step: 'M0' });
  assert.equal(started.statusCode, 200, started.body);
  return pilot;
}

// Puts a named pilot on the sixth starter mission with the charting it asks for done.
const reachM6 = (pilot) => app.prisma.playerOnboarding.update({
  where: { playerId: pilot.id }, data: { status: 'M6_ACTIVE', chartingCompletedAt: new Date() }
});

describe('GET /game/onboarding/pilot', () => {
  test('answers the unnamed pilot with nulls, then the saved name, gender and portrait', async () => {
    const pilot = await newPilot('PilotRead');
    const unnamed = await call(pilot, 'GET', '/game/onboarding/pilot');
    assert.equal(unnamed.statusCode, 200, unnamed.body);
    const before = await expectConforms(unnamed, 'GET', '/game/onboarding/pilot');
    assert.deepEqual(before, { needsPilotSetup: true, pilotName: null, gender: null, portrait: null });

    assert.equal((await post(pilot, 'pilot', nameBody())).statusCode, 200);
    const saved = await call(pilot, 'GET', '/game/onboarding/pilot');
    const after = await expectConforms(saved, 'GET', '/game/onboarding/pilot');
    assert.deepEqual(after, { needsPilotSetup: false, pilotName: 'Mae Orlov', gender: 'female', portrait });
  });

  test('answers a pilot from before pilot setup with its name and no gender or portrait', async () => {
    const pilot = await newPilot('PilotLegacy');
    await app.prisma.player.update({ where: { id: pilot.id }, data: { pilotName: 'Bob', pilotNamedAt: new Date() } });
    const res = await call(pilot, 'GET', '/game/onboarding/pilot');
    const answer = await expectConforms(res, 'GET', '/game/onboarding/pilot');
    assert.deepEqual(answer, { needsPilotSetup: false, pilotName: 'Bob', gender: null, portrait: null });
  });

  test('answers 401 when the player row is gone, and without a session', async () => {
    const pilot = await newPilot('PilotGone');
    await app.prisma.player.delete({ where: { id: pilot.id } });
    const gone = await call(pilot, 'GET', '/game/onboarding/pilot');
    assert.equal(gone.statusCode, 401, gone.body);
    assert.equal((await expectConforms(gone, 'GET', '/game/onboarding/pilot')).code, 'session_revoked');

    const anonymous = await app.inject({ method: 'GET', url: '/game/onboarding/pilot' });
    assert.equal(anonymous.statusCode, 401);
    await expectConforms(anonymous, 'GET', '/game/onboarding/pilot');
  });
});

describe('POST /game/onboarding/pilot', () => {
  test('names the pilot once: the identity, the story it starts and a token', async () => {
    const pilot = await newPilot('PilotName');
    const res = await post(pilot, 'pilot', nameBody({ pilotName: '  Kaelen   Vance ' }));
    assert.equal(res.statusCode, 200, res.body);
    const answer = await expectConforms(res, 'POST', '/game/onboarding/pilot');
    assert.equal(answer.pilotName, 'Kaelen Vance');
    assert.equal(answer.onboarding.status, 'STORY_STANCE');
    assert.equal(answer.onboarding.spawnFactionId, 'independent');
    assert.equal(answer.onboarding.backstory.factionStance, null);
    assert.equal(typeof answer.token, 'string');

    const again = await post(pilot, 'pilot', nameBody({ pilotName: 'Someone Else' }));
    assert.equal(again.statusCode, 409, again.body);
    assert.equal((await expectConforms(again, 'POST', '/game/onboarding/pilot')).error, 'pilot_already_named');
  });

  test('refuses a bad name, a portrait of another gender and a malformed request', async () => {
    const pilot = await newPilot('PilotRefused');
    const profane = await post(pilot, 'pilot', nameBody({ pilotName: 'Fuck' }));
    assert.equal(profane.statusCode, 400, profane.body);
    assert.equal((await expectConforms(profane, 'POST', '/game/onboarding/pilot')).error, 'pilot_name_profane');

    const tooShort = await post(pilot, 'pilot', nameBody({ pilotName: 'Al' }));
    assert.equal(tooShort.statusCode, 400, tooShort.body);
    assert.equal((await expectConforms(tooShort, 'POST', '/game/onboarding/pilot')).error, 'pilot_name_length');

    const mismatch = await post(pilot, 'pilot', nameBody({ gender: 'male' }));
    assert.equal(mismatch.statusCode, 400, mismatch.body);
    assert.equal((await expectConforms(mismatch, 'POST', '/game/onboarding/pilot')).error, 'pilot_portrait_invalid');

    const malformed = await post(pilot, 'pilot', nameBody({ gender: 'other' }));
    assert.equal(malformed.statusCode, 400, malformed.body);
    assert.equal((await expectConforms(malformed, 'POST', '/game/onboarding/pilot')).code, 'FST_ERR_VALIDATION');

    const anonymous = await app.inject({ method: 'POST', url: '/game/onboarding/pilot', payload: nameBody() });
    assert.equal(anonymous.statusCode, 401);
    await expectConforms(anonymous, 'POST', '/game/onboarding/pilot');
  });
});

describe('POST /game/onboarding/pilot/species', () => {
  test('answers the pilot with the species and a token, and its refusals', async () => {
    const { pilot } = await named('SpeciesAnswer');
    const res = await post(pilot, 'pilot/species', { species: 'reef' });
    assert.equal(res.statusCode, 200, res.body);
    const answer = await expectConforms(res, 'POST', '/game/onboarding/pilot/species');
    assert.equal(answer.portrait.species, 'reef');
    assert.equal(typeof answer.token, 'string');

    const other = await post(pilot, 'pilot/species', { species: 'plume' });
    assert.equal(other.statusCode, 409, other.body);
    assert.equal((await expectConforms(other, 'POST', '/game/onboarding/pilot/species')).error, 'pilot_species_already_set');

    const unnamed = await post(await newPilot('SpeciesUnnamed'), 'pilot/species', { species: 'reef' });
    assert.equal(unnamed.statusCode, 409, unnamed.body);
    assert.equal((await expectConforms(unnamed, 'POST', '/game/onboarding/pilot/species')).error, 'pilot_portrait_missing');

    const malformed = await post(pilot, 'pilot/species', { species: 'gorn' });
    assert.equal(malformed.statusCode, 400, malformed.body);
    assert.equal((await expectConforms(malformed, 'POST', '/game/onboarding/pilot/species')).code, 'FST_ERR_VALIDATION');

    const anonymous = await app.inject({ method: 'POST', url: '/game/onboarding/pilot/species', payload: { species: 'reef' } });
    assert.equal(anonymous.statusCode, 401);
    await expectConforms(anonymous, 'POST', '/game/onboarding/pilot/species');
  });
});

describe('GET /game/onboarding', () => {
  test('answers each stage of the story', async () => {
    const pilot = await newPilot('ViewStages');
    const setup = await call(pilot, 'GET', '/game/onboarding');
    assert.deepEqual(await expectConforms(setup, 'GET', '/game/onboarding'), {
      status: 'PILOT_SETUP', motivation: null, pilotQuirk: null, claimedMilestones: []
    });

    const storyteller = await named('ViewStance');
    const stanceView = await expectConforms(await call(storyteller.pilot, 'GET', '/game/onboarding'), 'GET', '/game/onboarding');
    assert.equal(stanceView.status, 'STORY_STANCE');
    assert.ok(stanceView.stanceOptions.length >= 1);
    assert.equal(stanceView.offeredMotivations, undefined);

    const picker = await named('ViewMotive');
    await post(picker.pilot, 'stance', { stance: picker.onboarding.stanceOptions[0] });
    const motiveView = await expectConforms(await call(picker.pilot, 'GET', '/game/onboarding'), 'GET', '/game/onboarding');
    assert.equal(motiveView.status, 'MOTIVATION_SELECT');
    assert.equal(motiveView.offeredMotivations.length, 3);
    assert.equal(motiveView.stanceOptions, undefined);
    assert.equal(motiveView.backstory.factionStance, picker.onboarding.stanceOptions[0]);
  });

  test('answers a pilot from before the story without a backstory, and 401 without a session', async () => {
    const pilot = await newPilot('ViewLegacy');
    await app.prisma.player.update({ where: { id: pilot.id }, data: { pilotName: 'Bob', pilotNamedAt: new Date() } });
    const legacy = await expectConforms(await call(pilot, 'GET', '/game/onboarding'), 'GET', '/game/onboarding');
    assert.equal(legacy.status, 'COMPLETED_LEGACY');
    assert.equal(legacy.backstory, undefined);

    const anonymous = await app.inject({ method: 'GET', url: '/game/onboarding' });
    assert.equal(anonymous.statusCode, 401);
    await expectConforms(anonymous, 'GET', '/game/onboarding');
  });
});

describe('POST /game/onboarding/stance', () => {
  test('takes an offered stance, and refuses another, a repeat and a malformed request', async () => {
    const { pilot, onboarding } = await named('StanceAnswers');
    const early = await post(pilot, 'motivation', { motivation: 'DEBT' });
    assert.equal(early.statusCode, 409, early.body);
    assert.equal((await expectConforms(early, 'POST', '/game/onboarding/motivation')).error, 'onboarding_wrong_step');

    const notOffered = ['BLAME', 'PEACEFUL', 'VEIL_LOYAL'].find((stance) => !onboarding.stanceOptions.includes(stance));
    const refused = await post(pilot, 'stance', { stance: notOffered });
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal((await expectConforms(refused, 'POST', '/game/onboarding/stance')).error, 'stance_not_offered');

    const malformed = await post(pilot, 'stance', { stance: 'NOPE' });
    assert.equal(malformed.statusCode, 400, malformed.body);
    assert.equal((await expectConforms(malformed, 'POST', '/game/onboarding/stance')).code, 'FST_ERR_VALIDATION');

    const taken = await post(pilot, 'stance', { stance: onboarding.stanceOptions[0] });
    assert.equal(taken.statusCode, 200, taken.body);
    const answer = await expectConforms(taken, 'POST', '/game/onboarding/stance');
    assert.equal(answer.onboarding.status, 'MOTIVATION_SELECT');
    assert.equal(answer.onboarding.offeredMotivations.length, 3);
    assert.equal(answer.credits, 0);
    assert.equal(answer.granted, undefined);

    const again = await post(pilot, 'stance', { stance: onboarding.stanceOptions[0] });
    assert.equal(again.statusCode, 409, again.body);
    assert.equal((await expectConforms(again, 'POST', '/game/onboarding/stance')).error, 'onboarding_wrong_step');

    const anonymous = await app.inject({ method: 'POST', url: '/game/onboarding/stance', payload: { stance: onboarding.stanceOptions[0] } });
    assert.equal(anonymous.statusCode, 401);
    await expectConforms(anonymous, 'POST', '/game/onboarding/stance');
  });
});

describe('POST /game/onboarding/motivation', () => {
  test('takes an offered motivation and rolls the quirk; refuses another, a repeat and a malformed request', async () => {
    const { pilot, onboarding } = await named('MotiveAnswers');
    const stanced = json(await post(pilot, 'stance', { stance: onboarding.stanceOptions[0] }));
    const offered = stanced.onboarding.offeredMotivations;

    const other = MOTIVATIONS.find((motivation) => !offered.includes(motivation));
    const refused = await post(pilot, 'motivation', { motivation: other });
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal((await expectConforms(refused, 'POST', '/game/onboarding/motivation')).error, 'motivation_not_offered');

    const malformed = await post(pilot, 'motivation', { motivation: 'NOPE' });
    assert.equal(malformed.statusCode, 400, malformed.body);
    assert.equal((await expectConforms(malformed, 'POST', '/game/onboarding/motivation')).code, 'FST_ERR_VALIDATION');

    const chosen = await post(pilot, 'motivation', { motivation: offered[0] });
    assert.equal(chosen.statusCode, 200, chosen.body);
    const answer = await expectConforms(chosen, 'POST', '/game/onboarding/motivation');
    assert.equal(answer.onboarding.status, 'M0_INTRO');
    assert.equal(answer.onboarding.motivation, offered[0]);
    assert.equal(typeof answer.onboarding.pilotQuirk.id, 'string');
    assert.equal(typeof answer.onboarding.pilotQuirk.name, 'string');
    assert.ok(answer.onboarding.claimedMilestones.includes('STANCE_REP_APPLIED'));

    const again = await post(pilot, 'motivation', { motivation: offered[0] });
    assert.equal(again.statusCode, 409, again.body);
    assert.equal((await expectConforms(again, 'POST', '/game/onboarding/motivation')).error, 'onboarding_wrong_step');
  });
});

describe('POST /game/onboarding/advance', () => {
  test('completes missions with what each grants, and refuses a step out of turn or not yet done', async () => {
    const pilot = await begun('AdvanceAnswers');
    const advance = (step) => post(pilot, 'advance', { step });

    const started = await advance('M0');
    assert.equal(started.statusCode, 200, started.body);
    assert.equal((await expectConforms(started, 'POST', '/game/onboarding/advance')).granted, null, 'M0 was passed by begun()');

    const early = await advance('M2');
    assert.equal(early.statusCode, 409, early.body);
    assert.equal((await expectConforms(early, 'POST', '/game/onboarding/advance')).error, 'onboarding_wrong_step');

    const undone = await advance('M1');
    assert.equal(undone.statusCode, 409, undone.body);
    assert.equal((await expectConforms(undone, 'POST', '/game/onboarding/advance')).error, 'onboarding_step_incomplete');

    const malformed = await advance('M9');
    assert.equal(malformed.statusCode, 400, malformed.body);
    assert.equal((await expectConforms(malformed, 'POST', '/game/onboarding/advance')).code, 'FST_ERR_VALIDATION');

    await app.prisma.cargoSale.create({
      data: {
        playerId: pilot.id, nonce: randomBytes(16), leaseId: randomUUID(), seq: 1n, stationId: randomUUID(), totalCredits: 150,
        items: [{ resource_type: 'FERRITE', units_milli: 15_000, grade: 0, purity_bp: 10_000 }], soldAtMs: BigInt(Date.now())
      }
    });
    const m1 = await advance('M1');
    assert.equal(m1.statusCode, 200, m1.body);
    const first = await expectConforms(m1, 'POST', '/game/onboarding/advance');
    assert.equal(first.onboarding.status, 'M2_ACTIVE');
    assert.ok(first.granted.xp >= 75);

    const repeat = await advance('M1');
    assert.equal(repeat.statusCode, 200, repeat.body);
    assert.equal((await expectConforms(repeat, 'POST', '/game/onboarding/advance')).granted, null);

    const m2 = await advance('M2');
    assert.equal(m2.statusCode, 200, m2.body);
    const rebate = await expectConforms(m2, 'POST', '/game/onboarding/advance');
    assert.equal(rebate.granted.credits, 300);
    assert.equal(rebate.credits, 300);
  });

  test('brings the navigator of M6 aboard or onto standby, and refuses it when neither has room', async () => {
    const { pilot } = await named('AdvanceNavigator');
    await reachM6(pilot);
    // Every berth that could take a navigator is taken: one aboard, and the two standby places.
    await addCrew(pilot, { crewClass: 'NAVIGATOR' });
    await addCrew(pilot, { status: 'STANDBY', spaceshipId: null });
    await addCrew(pilot, { status: 'STANDBY', spaceshipId: null });
    const full = await post(pilot, 'advance', { step: 'M6' });
    assert.equal(full.statusCode, 409, full.body);
    assert.equal((await expectConforms(full, 'POST', '/game/onboarding/advance')).error, 'onboarding_crew_roster_full');

    const { pilot: spare } = await named('AdvanceSpare');
    await reachM6(spare);
    const hired = await post(spare, 'advance', { step: 'M6' });
    assert.equal(hired.statusCode, 200, hired.body);
    const answer = await expectConforms(hired, 'POST', '/game/onboarding/advance');
    assert.equal(answer.onboarding.status, 'M7_ACTIVE');
    assert.equal(typeof answer.granted.crewId, 'string');
    assert.equal(answer.granted.credits, undefined);
    assert.equal(answer.granted.xp, undefined);
  });

  test('grants experience for M3 once the hull is fitted', async () => {
    const { pilot } = await named('AdvanceExperience');
    await app.prisma.playerOnboarding.update({ where: { playerId: pilot.id }, data: { status: 'M3_ACTIVE' } });
    const ship = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
    await app.prisma.shipComponentRecord.updateMany({ where: { spaceshipId: ship.id, type: 'HULL' }, data: { tier: 2 } });
    const res = await post(pilot, 'advance', { step: 'M3' });
    assert.equal(res.statusCode, 200, res.body);
    const answer = await expectConforms(res, 'POST', '/game/onboarding/advance');
    assert.equal(answer.onboarding.status, 'M4_ACTIVE');
    assert.ok(answer.granted.xp > 0);
    assert.equal(answer.granted.credits, undefined);
  });

  test('grants nothing for a step that has no reward: granted is an empty object', async () => {
    const { pilot } = await named('AdvanceEmpty');
    await app.prisma.playerOnboarding.update({ where: { playerId: pilot.id }, data: { status: 'M0_INTRO' } });
    const res = await post(pilot, 'advance', { step: 'M0' });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual((await expectConforms(res, 'POST', '/game/onboarding/advance')).granted, {});
  });
});

describe('POST /game/onboarding/skip', () => {
  test('leaves the story, answers the same again, and refuses a pilot that is not named', async () => {
    const { pilot } = await named('SkipAnswers');
    const skipped = await post(pilot, 'skip');
    assert.equal(skipped.statusCode, 200, skipped.body);
    const answer = await expectConforms(skipped, 'POST', '/game/onboarding/skip');
    assert.equal(answer.onboarding.status, 'SKIPPED');
    assert.equal(answer.granted, undefined);

    const again = await post(pilot, 'skip');
    assert.equal(again.statusCode, 200, again.body);
    assert.equal((await expectConforms(again, 'POST', '/game/onboarding/skip')).onboarding.status, 'SKIPPED');

    const unnamed = await newPilot('SkipUnnamed');
    const refused = await post(unnamed, 'skip');
    assert.equal(refused.statusCode, 409, refused.body);
    assert.equal((await expectConforms(refused, 'POST', '/game/onboarding/skip')).error, 'onboarding_wrong_step');

    const anonymous = await app.inject({ method: 'POST', url: '/game/onboarding/skip' });
    assert.equal(anonymous.statusCode, 401);
    await expectConforms(anonymous, 'POST', '/game/onboarding/skip');
  });
});

describe('POST /game/settings/player-hails', () => {
  test('saves the setting and answers a token; a malformed request is refused', async () => {
    const pilot = await newPilot('Hails');
    const off = await call(pilot, 'POST', '/game/settings/player-hails', { playerHails: false });
    assert.equal(off.statusCode, 200, off.body);
    const answer = await expectConforms(off, 'POST', '/game/settings/player-hails');
    assert.equal(answer.playerHails, false);
    assert.equal(app.jwt.verify(answer.token).player_hails, false);

    const on = await call(pilot, 'POST', '/game/settings/player-hails', { playerHails: true });
    assert.equal((await expectConforms(on, 'POST', '/game/settings/player-hails')).playerHails, true);

    const malformed = await call(pilot, 'POST', '/game/settings/player-hails', {});
    assert.equal(malformed.statusCode, 400, malformed.body);
    assert.equal((await expectConforms(malformed, 'POST', '/game/settings/player-hails')).code, 'FST_ERR_VALIDATION');

    const anonymous = await app.inject({ method: 'POST', url: '/game/settings/player-hails', payload: { playerHails: true } });
    assert.equal(anonymous.statusCode, 401);
    await expectConforms(anonymous, 'POST', '/game/settings/player-hails');
  });
});
