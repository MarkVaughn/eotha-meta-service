import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, sign } from 'node:crypto';
import { app, call, closeApp, json, newPilot, receiptAtOrigin, rtseKey, setCredits, signedOffer } from './helpers.js';
import { canonicalClaimPayload } from '../src/lib/mission-claim.js';
import { CAREERS, FATES, RELATIVE_NAMES } from '../src/config/onboarding.js';
import { MOTIVATIONS, PILOT_QUIRKS, quirkIdsOf } from '../src/config/pilot-quirks.js';
import {
  backstorySeed, generateBackstory, offeredMotivations, rollPilotQuirk, stanceOptions, stanceStandings
} from '../src/lib/backstory.js';
import { recordOnboardingExpedition } from '../src/lib/onboarding.js';
import { effectIdsFor } from '../src/lib/captain.js';
import { computeShipAttributes, defaultComponents, repairQuote } from '../src/config/components.js';
import { crewCustomsMults } from '../src/config/customs.js';
import { promotionTerms, seniorityXpGain } from '../src/config/crew-morale.js';
import { signingBonusCredits, startingMorale } from '../src/config/crew.js';

after(closeApp);

const SPAWNS = ['alpha', 'beta', 'gamma', 'independent'];
const story = (i, spawnFactionId = SPAWNS[i % SPAWNS.length]) => {
  const seed = backstorySeed(`pilot-${i}`, 'Bob Vance');
  return { seed, backstory: generateBackstory(seed, { pilotName: 'Bob Vance', spawnFactionId }) };
};

// The plan's stances for each fate, and for suspicious illness each suspect.
const SIDE = ['BLAME', 'LOYAL'];
const SEARCH = ['SEARCHING', 'VEIL_TIPS'];
const STANCES_BY_STORY = {
  FACTION_ALPHA: SIDE, FACTION_BETA: SIDE, PIRATES: ['VEIL_LOYAL'], CIVILIAN_CASUALTY: ['VEIL_LOYAL'],
  NATURAL_DEATH: ['PEACEFUL'], ILLNESS_ORDINARY: ['PEACEFUL'], MISSING_LOST: SEARCH,
  'ILLNESS_SUSPICIOUS:alpha': SIDE, 'ILLNESS_SUSPICIOUS:beta': SIDE,
  'ILLNESS_SUSPICIOUS:pirates': SEARCH, 'ILLNESS_SUSPICIOUS:unknown': SEARCH
};
const storyKey = ({ causeOfDeath, suspectSource }) =>
  (causeOfDeath === 'ILLNESS_SUSPICIOUS' ? `${causeOfDeath}:${suspectSource}` : causeOfDeath);

describe('backstory', () => {
  test('offers the stances its fate and suspect call for', () => {
    const seen = new Set();
    for (let i = 0; i < 2000; i += 1) {
      const { backstory } = story(i);
      assert.deepEqual(stanceOptions(backstory), STANCES_BY_STORY[storyKey(backstory)], storyKey(backstory));
      seen.add(storyKey(backstory));
    }
    assert.deepEqual([...seen].sort(), Object.keys(STANCES_BY_STORY).sort());
  });

  test('is the same for the same pilot and name, however the name is spaced', () => {
    assert.equal(backstorySeed('id', '  Bob   Vance '), backstorySeed('id', 'bob vance'));
    assert.deepEqual(story(7).backstory, story(7).backstory);
  });

  test('never pairs a career with a fate, relation or age it rules out, nor names the relative after the pilot', () => {
    for (let i = 0; i < 2000; i += 1) {
      const { backstory } = story(i);
      const career = CAREERS[backstory.relativeCareer];
      assert.ok(FATES.includes(backstory.causeOfDeath));
      assert.ok(career.fates.includes(backstory.causeOfDeath), `${backstory.relativeCareer} ${backstory.causeOfDeath}`);
      if (career.relations) assert.ok(career.relations.includes(backstory.relationKey));
      if (backstory.causeOfDeath === 'MISSING_LOST') assert.ok(['PILOT', 'SCOUT', 'MINER'].includes(backstory.relativeCareer));
      if (backstory.relationKey === 'childhood_friend') assert.equal(backstory.relativeAgeBracket, 'young');
      if (backstory.relationKey === 'aunt_uncle') assert.notEqual(backstory.relativeGender, 'nonbinary');
      assert.ok(RELATIVE_NAMES.includes(backstory.relativeName));
    }
    const seed = backstorySeed('x', RELATIVE_NAMES[0]);
    for (let i = 0; i < 500; i += 1) {
      assert.notEqual(generateBackstory(`${seed}${i}`, { pilotName: RELATIVE_NAMES[0], spawnFactionId: 'alpha' }).relativeName, RELATIVE_NAMES[0]);
    }
  });

  test('every stance of every story offers three different motivations', () => {
    for (let i = 0; i < 2000; i += 1) {
      const { seed, backstory } = story(i);
      assert.deepEqual(offeredMotivations(seed, backstory), []);
      for (const factionStance of stanceOptions(backstory)) {
        const offered = offeredMotivations(seed, { ...backstory, factionStance });
        assert.equal(new Set(offered).size, 3, `${backstory.causeOfDeath} ${factionStance}`);
        assert.ok(offered.every((motivation) => MOTIVATIONS.includes(motivation)));
      }
    }
  });

  test('a stance moves standing only as it says, the loss first', () => {
    const faction = { involvedFactionId: 'alpha' };
    assert.deepEqual(stanceStandings(faction, 'BLAME'), [['alpha', -50], ['beta', 50]]);
    assert.deepEqual(stanceStandings(faction, 'LOYAL'), [['beta', -50], ['alpha', 50]]);
    assert.deepEqual(stanceStandings({ involvedFactionId: null }, 'VEIL_TIPS'), [['gamma', 50]]);
    assert.deepEqual(stanceStandings({ involvedFactionId: null }, 'PEACEFUL'), []);
  });
});

describe('pilot quirks', () => {
  test('there are three for each motivation, and a roll picks one of them', () => {
    assert.equal(Object.keys(PILOT_QUIRKS).length, 24);
    for (const motivation of MOTIVATIONS) {
      assert.equal(quirkIdsOf(motivation).length, 3, motivation);
      assert.ok(quirkIdsOf(motivation).includes(rollPilotQuirk('seed', motivation)));
    }
  });

  test('act as one of the captain\'s effects', () => {
    assert.deepEqual(effectIdsFor({ unlockedTraits: [], quirkId: 'PQ_STARGAZER' }), ['PQ_STARGAZER']);
    const base = computeShipAttributes(defaultComponents());
    const quirked = (id) => computeShipAttributes(defaultComponents(), 0, [id]);
    assert.deepEqual([base.sensor_range_m, quirked('PQ_STARGAZER').sensor_range_m], [15, 16.5]);
    assert.equal(quirked('PQ_LIFEBOAT_HAND').passenger_capacity, base.passenger_capacity + 1);
    assert.equal(crewCustomsMults([], ['PQ_CLEAN_TRANSPONDER']).customs_evasion_mult, 0.9);
    assert.equal(crewCustomsMults([], ['PQ_CLEAN_TRANSPONDER']).bribe_cost_mult, 0.9);
    assert.equal(repairQuote('HULL', 1, 80, ['PQ_BUILT_TO_LAST']).repairCost, 85);
    assert.equal(startingMorale('Q01', ['PQ_WARM_BERTH']), startingMorale('Q01') + 8);
    assert.equal(signingBonusCredits('NOVICE', 'Q01', ['PQ_SHREWD_FACTOR']), 450);
    const member = { rank: 'NOVICE', quirkId: 'Q01' };
    assert.equal(promotionTerms(member, ['PQ_KNOWN_HULL']).feeCredits, Math.round(promotionTerms(member).feeCredits * 0.85));
    assert.equal(seniorityXpGain(member, 100, {}, ['PQ_MENTOR_EYE']), 115);
  });
});

const portrait = {
  gender: 'female', bodyType: 'average', age: 'adult', skin: 'olive', eyes: 'hazel',
  hair: { style: 'bob', color: 'chestnut', facial: 'none' }, accessories: [], clothes: { color: 'teal' }
};
const view = async (pilot) => json(await call(pilot, 'GET', '/game/onboarding'));
const post = async (pilot, path, payload, status = 200) => {
  const res = await call(pilot, 'POST', `/game/onboarding/${path}`, payload);
  assert.equal(res.statusCode, status, `${path}: ${res.body}`);
  return json(res);
};
const named = async (prefix) => {
  const pilot = await newPilot(prefix);
  const body = await post(pilot, 'pilot', { pilotName: 'Mae Orlov', gender: 'female', portrait });
  return { pilot, onboarding: body.onboarding };
};
// Through the story to the first mission.
const begun = async (prefix) => {
  const { pilot, onboarding } = await named(prefix);
  const afterStance = await post(pilot, 'stance', { stance: onboarding.stanceOptions[0] });
  await post(pilot, 'motivation', { motivation: afterStance.onboarding.offeredMotivations[0] });
  await post(pilot, 'advance', { step: 'M0' });
  return pilot;
};

const acceptMission = async (pilot, type) => {
  const offer = signedOffer(pilot, { type, required_berths: 0 });
  const res = await call(pilot, 'POST', '/game/missions/accept', { offer, dockedReceipt: receiptAtOrigin(pilot, offer) });
  assert.equal(res.statusCode, 200, res.body);
  return json(res).active;
};
const completeMission = async (pilot, active) => {
  const claim = {
    missionId: active.mission_id,
    playerShipId: pilot.id,
    destinationStationId: active.offer.destination_station_id,
    acceptedAtMs: active.accepted_at_ms,
    completedAtMs: active.accepted_at_ms + 60_000,
    durationTakenMs: 60_000,
    rewardCredits: active.offer.reward_credits,
    reputationChange: active.offer.reputation_change
  };
  claim.signature = sign(null, canonicalClaimPayload(claim), rtseKey).toString('base64');
  const res = await call(pilot, 'POST', '/game/missions/complete', { claim });
  assert.equal(res.statusCode, 200, res.body);
};

describe('onboarding', () => {
  test('a new pilot has a pilot to set up, then a story and a stance to take', async () => {
    const pilot = await newPilot('Story');
    assert.equal((await view(pilot)).status, 'PILOT_SETUP');
    const body = await post(pilot, 'pilot', { pilotName: 'Mae Orlov', gender: 'female', portrait });
    assert.equal(body.onboarding.status, 'STORY_STANCE');
    assert.equal(body.onboarding.spawnFactionId, 'independent');
    assert.deepEqual(body.onboarding.stanceOptions, STANCES_BY_STORY[storyKey(body.onboarding.backstory)]);
  });

  test('takes only an offered stance and motivation, and grants the quirk and standing once', async () => {
    const { pilot, onboarding } = await named('Stance');
    await post(pilot, 'motivation', { motivation: 'DEBT' }, 409);
    const refused = ['BLAME', 'PEACEFUL', 'VEIL_LOYAL'].find((stance) => !onboarding.stanceOptions.includes(stance));
    assert.equal((await post(pilot, 'stance', { stance: refused }, 400)).error, 'stance_not_offered');
    const stance = onboarding.stanceOptions[0];
    const { onboarding: choosing } = await post(pilot, 'stance', { stance });
    assert.equal(choosing.status, 'MOTIVATION_SELECT');
    assert.equal(choosing.offeredMotivations.length, 3);
    const other = MOTIVATIONS.find((motivation) => !choosing.offeredMotivations.includes(motivation));
    assert.equal((await post(pilot, 'motivation', { motivation: other }, 400)).error, 'motivation_not_offered');

    const motivation = choosing.offeredMotivations[2];
    const chosen = await post(pilot, 'motivation', { motivation });
    assert.equal(chosen.onboarding.status, 'M0_INTRO');
    const quirkId = chosen.onboarding.pilotQuirk.id;
    assert.equal(PILOT_QUIRKS[quirkId].motivation, motivation);
    const captain = await app.prisma.captain.findUnique({ where: { playerId: pilot.id } });
    assert.equal(captain.quirkId, quirkId);
    const factions = app.jwt.verify(chosen.token).factions;
    for (const [factionId, delta] of stanceStandings(onboarding.backstory, stance)) assert.equal(factions[factionId], delta);
    await post(pilot, 'motivation', { motivation }, 409);
  });

  test('M1 counts ferrite and iron regolith, held, at a refiner or collected from one', async () => {
    const pilot = await begun('Regolith');
    const advance = (status) => post(pilot, 'advance', { step: 'M1' }, status);
    const lot = (resource_type, units_milli) => ({ resource_type, units_milli, grade: 1, purity_bp: 6500 });
    const job = (collectedAt, inputLots, outputLots) => app.prisma.refineJob.create({
      data: {
        playerId: pilot.id, stationId: randomUUID(), systemH3: '8828308281fffff', yieldBp: 6000, inputLots,
        outputLots, feeCredits: 0, readyAt: new Date(), collectedAt
      }
    });
    await app.prisma.cargoLease.create({
      data: {
        id: randomUUID(), playerId: pilot.id, generation: 1,
        lots: [lot('IRON', 1950), lot('FERRITE', 1950), lot('REGOLITH_SILICON', 20_000)]
      }
    });
    // Mined: 5 m3 of each, both refined and collected, part of the ferrite having been lost in refining.
    await job(new Date(), [lot('REGOLITH_IRON', 5000), lot('FERRITE', 5000)], [lot('IRON', 1950), lot('FERRITE', 1950)]);
    await job(null, [lot('FERRITE', 4999)], [lot('FERRITE', 1949)]);
    await advance(409);
    await job(null, [lot('FERRITE', 1)], [lot('FERRITE', 1)]);
    assert.equal((await advance()).onboarding.status, 'M2_ACTIVE');
  });

  test('completes each mission only once it is on record, and grants its reward once', async () => {
    const pilot = await begun('Chain');
    await setCredits(pilot, 0);
    const advance = (step, status) => post(pilot, 'advance', { step }, status);
    const ship = () => app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });

    assert.equal((await advance('M2', 409)).error, 'onboarding_wrong_step');
    assert.equal((await advance('M1', 409)).error, 'onboarding_step_incomplete');
    await app.prisma.cargoSale.create({
      data: {
        playerId: pilot.id, nonce: randomBytes(16), leaseId: randomUUID(), seq: 1n, stationId: randomUUID(), totalCredits: 150,
        items: [{ resource_type: 'FERRITE', units_milli: 15_000, grade: 0, purity_bp: 10_000 }], soldAtMs: BigInt(Date.now())
      }
    });
    const m1 = await advance('M1');
    assert.ok(m1.granted.xp >= 75);
    assert.equal(m1.onboarding.status, 'M2_ACTIVE');
    assert.deepEqual((await advance('M1')).granted, null, 'a repeat grants nothing');

    const m2 = await advance('M2');
    assert.equal(m2.granted.credits, 300);
    assert.equal(m2.credits, 300);

    await advance('M3', 409);
    await app.prisma.shipComponentRecord.updateMany({ where: { spaceshipId: (await ship()).id, type: 'HULL' }, data: { tier: 2 } });
    await advance('M3');

    await advance('M4', 409);
    await app.prisma.crewShoreLeave.create({
      data: { spaceshipId: (await ship()).id, stationId: randomUUID(), lastLeaveAtMs: BigInt(Date.now()), lastInnStayAtMs: BigInt(Date.now()) }
    });
    await advance('M4');

    await app.prisma.planetChart.create({
      data: {
        playerId: pilot.id, planetId: `p-${randomUUID()}`, systemH3: '8828308281fffff', completedAtMs: BigInt(Date.now()),
        signature: 'x', surveyJson: {}, soldAt: new Date()
      }
    });
    await completeMission(pilot, await acceptMission(pilot, 'MISSION_TYPE_PASSAGE'));
    await advance('M5', 409);
    const charting = await acceptMission(pilot, 'MISSION_TYPE_CHARTING');
    await advance('M5');

    assert.equal((await advance('M6', 409)).error, 'onboarding_step_incomplete');
    await completeMission(pilot, charting);
    const m6 = await advance('M6');
    const navigator = await app.prisma.crewMember.findUnique({ where: { id: m6.granted.crewId } });
    assert.deepEqual([navigator.crewClass, navigator.rank], ['NAVIGATOR', 'NOVICE']);
    assert.equal(app.jwt.verify(m6.token).onboarding_m7, true);

    await advance('M7', 409);
    await recordOnboardingExpedition(app.prisma, pilot.id);
    const m7 = await advance('M7');
    assert.equal(m7.onboarding.status, 'COMPLETED');
    assert.equal(app.jwt.verify(m7.token).onboarding_m7, false);
    await post(pilot, 'skip', undefined, 409);
  });

  test('can be skipped, and nothing more is granted', async () => {
    const pilot = await begun('Skip');
    assert.equal((await post(pilot, 'skip')).onboarding.status, 'SKIPPED');
    assert.equal((await post(pilot, 'skip')).onboarding.status, 'SKIPPED');
    await post(pilot, 'advance', { step: 'M1' }, 409);
  });

  test('is never shown to a pilot named before it', async () => {
    const pilot = await newPilot('Legacy');
    await app.prisma.player.update({ where: { id: pilot.id }, data: { pilotName: 'Bob', pilotNamedAt: new Date() } });
    assert.equal((await view(pilot)).status, 'COMPLETED_LEGACY');
    await post(pilot, 'skip', undefined, 409);
  });
});
