// A crew member promoted to Captain keeps its crew quirk's effects on the ship, payouts, reputation and customs, helpful
// and harmful alike (src/config/crew.js withCaptain), and none of its morale or pay mechanics.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  PASSWORD, addCrew, app, attestationHeaders, call, closeApp, dockedReceipt, json, newPilot, receiptAtOrigin, rtseKey,
  signedOffer
} from './helpers.js';
import { canonicalClaimPayload } from '../src/lib/mission-claim.js';
import { missionOfferVersion } from '../src/lib/mission-offer.js';
import { computeShipAttributes } from '../src/config/components.js';
import { LEVEL_XP } from '../src/config/captain.js';
import { crewMissionPayoutMult, innateEffectId, innateMember, withCaptain } from '../src/config/crew.js';
import { effectIdsFor } from '../src/lib/captain.js';
import { withCrewReputationBonus } from '../src/lib/reputation.js';

before(async () => { await app.ready(); });
after(closeApp);

const [COOL_HEADED, NERVOUS_TELL, CHARMING, SPARTAN, PERFECTIONIST, LOYALIST, DISCREET, BY_THE_BOOK, UNDERWORLD] =
  ['Q04', 'Q08', 'Q13', 'Q14', 'Q15', 'Q16', 'Q18', 'Q19', 'Q20'];
// A Chef changes no ship attribute, so what moves is the quirk's alone.
const member = (quirkId, overrides = {}) => ({ crewClass: 'CHEF', rank: 'NOVICE', morale: 75, quirkId, homeFactionId: 'independent', ...overrides });
const captain = (quirkId, homeFactionId = null) =>
  [innateEffectId({ innateClass: 'CHEF', innateRank: 'ADEPT', quirkId, homeFactionId })];

describe('a promoted captain\'s quirk (pure)', () => {
  const attrs = (traits, crew = []) => computeShipAttributes([], 0, traits, crew);
  const pick = (traits, crew) => {
    const a = attrs(traits, crew);
    return {
      customs: a.customs_evasion_mult, covert: a.covert_exposure_mult,
      citadel: a.citadel_inspection_mult, tuning: a.tuning_tolerance_hz
    };
  };
  const plain = { customs: 1, covert: 1, citadel: 1, tuning: 100 };

  // Alone, then beside a Novice Chef with the same quirk: ship multipliers count once, customs shares add up, and only
  // the member brings the Chef's 0.05 class share (x1.03 with Cool-Headed, none with By-the-Book).
  const cases = [
    ['Cool-Headed', COOL_HEADED, { customs: 0.95 }, { customs: 0.8485 }],
    ['Charming', CHARMING, { customs: 0.92 }, { customs: 0.79 }],
    ['Discreet', DISCREET, { customs: 0.9, covert: 0.88 }, { customs: 0.75, covert: 0.88 }],
    ['Underworld Ties', UNDERWORLD, { customs: 0.85, citadel: 1.12 }, { customs: 0.65, citadel: 1.12 }],
    ['By-the-Book', BY_THE_BOOK, { citadel: 0.85 }, { citadel: 0.85 }],
    ['Nervous Tell', NERVOUS_TELL, { customs: 1.06 }, { customs: 1.07 }]
  ];
  for (const [name, quirkId, alone, together] of cases) {
    test(`${name} acts on the ship from the captain's seat`, () => {
      assert.deepEqual(pick(captain(quirkId)), { ...plain, ...alone });
      assert.deepEqual(pick(captain(quirkId), [member(quirkId)]), { ...plain, ...together });
    });
  }

  test('the captain never leaks and brings no bribe discount', () => {
    assert.equal(attrs(captain(NERVOUS_TELL)).customs_evasion_mult, 1.06);
    const smuggler = innateEffectId({ innateClass: 'SMUGGLER', innateRank: 'MASTER', quirkId: NERVOUS_TELL });
    assert.equal(attrs([smuggler]).customs_evasion_mult, 1.06);
    assert.equal(attrs([smuggler]).bribe_cost_mult, 1);
  });

  test('a Perfectionist captain tunes 10 Hz wider without morale, once with a Perfectionist member', () => {
    const tolerance = (traits, crew) => attrs(traits, crew).tuning_tolerance_hz;
    assert.equal(tolerance(captain(PERFECTIONIST)), 110);
    assert.equal(tolerance(captain(PERFECTIONIST), [member(PERFECTIONIST, { morale: 90 })]), 110);
    assert.equal(tolerance(captain(PERFECTIONIST), [member(PERFECTIONIST, { morale: 87 })]), 110);
    assert.equal(tolerance(captain(CHARMING)), 100);
    assert.equal(tolerance(captain(CHARMING), [member(PERFECTIONIST, { morale: 87 })]), 100);
    assert.equal(tolerance(captain(CHARMING), [member(PERFECTIONIST, { morale: 90 })]), 110);
  });

  test('Charming, Spartan and Underworld Ties move the captain\'s mission rewards, once', () => {
    const overt = { covert: false, sponsorFactionId: 'alpha', vip: false };
    for (const [quirkId, mission, expected] of [
      [CHARMING, {}, 1.06], [SPARTAN, { vip: true }, 0.9], [SPARTAN, {}, 1],
      [UNDERWORLD, { covert: true }, 1.12], [UNDERWORLD, { sponsorFactionId: 'gamma' }, 1.12], [UNDERWORLD, {}, 1]
    ]) {
      const mult = (crew) => crewMissionPayoutMult(withCaptain(crew, captain(quirkId)), { ...overt, ...mission });
      assert.equal(mult([]), expected, quirkId);
      assert.equal(mult([member(quirkId)]), expected, quirkId);
    }
  });

  test('By-the-Book and Discreet move the captain\'s overt reputation gain, once', () => {
    for (const [quirkId, expected] of [[BY_THE_BOOK, 22], [DISCREET, 17]]) {
      const gain = (crew, delta = 20, options = {}) => withCrewReputationBonus(delta, crew, 'alpha', { traits: captain(quirkId), ...options });
      assert.equal(gain([]), expected);
      assert.equal(gain([member(quirkId)]), expected);
      assert.equal(gain([], 20, { covert: true }), 20);
      assert.equal(gain([], -20), -20);
    }
  });

  test('a Loyalist captain raises gains with its home faction only, once', () => {
    const gain = (factionId, home, crew = []) => withCrewReputationBonus(20, crew, factionId, { traits: captain(LOYALIST, home) });
    assert.equal(gain('alpha', 'alpha'), 22);
    assert.equal(gain('beta', 'alpha'), 20);
    assert.equal(gain('alpha', null), 20);
    assert.equal(gain('alpha', 'alpha', [member(LOYALIST, { homeFactionId: 'alpha' })]), 22);
    assert.equal(gain('beta', 'alpha', [member(LOYALIST, { homeFactionId: 'beta' })]), 22);
    assert.equal(innateMember(captain(LOYALIST)[0]).homeFactionId, null);
  });

  test('a starter captain and an Academy recruit hold no crew quirk', () => {
    const starter = effectIdsFor({ unlockedTraits: [], quirkId: 'PQ_STARGAZER' });
    const recruit = effectIdsFor({ unlockedTraits: [], originType: 'ACADEMY_RECRUIT', quirkId: null });
    for (const traits of [starter, recruit]) assert.deepEqual(withCaptain([], traits), []);
    assert.deepEqual(pick(recruit), plain);
  });
});

const captainRow = (pilot) => app.prisma.captain.findUnique({ where: { playerId: pilot.id } });

// Lets the pilot's captain retire with no fee, in favor of `successor`.
async function retire(pilot, successor) {
  await call(pilot, 'GET', '/game/captain');
  await app.prisma.captain.update({ where: { playerId: pilot.id }, data: { xp: LEVEL_XP[9], level: 10 } });
  const res = await call(pilot, 'POST', '/game/captain/retire', { ...successor, dockedReceipt: dockedReceipt(pilot) });
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
}

// A pilot whose Captain was promoted from a Chef with `quirkId`.
async function promoted(quirkId, overrides = {}) {
  const pilot = await newPilot('Promoted');
  const chef = await addCrew(pilot, { quirkId, rank: 'ADEPT', morale: 85, ...overrides });
  const body = await retire(pilot, { successorType: 'PROMOTED_CREW', successorCrewId: chef.id });
  return { pilot, body };
}

// Accepts and completes an offer, paid at its reward, and answers both.
async function fly(pilot, overrides = {}) {
  const offer = signedOffer(pilot, { reward_credits: 1000, required_berths: 1, ...overrides });
  const held = await call(pilot, 'POST', '/game/missions/accept', { offer, dockedReceipt: receiptAtOrigin(pilot, offer) });
  assert.equal(held.statusCode, 200, held.body);
  const { active, token } = json(held);
  const claim = {
    missionId: active.mission_id, playerShipId: pilot.id, destinationStationId: active.offer.destination_station_id,
    acceptedAtMs: active.accepted_at_ms, completedAtMs: active.accepted_at_ms + 60_000, durationTakenMs: 60_000,
    rewardCredits: active.offer.reward_credits, reputationChange: active.offer.reputation_change,
    wasDetected: false, exposureScoreMilli: 0, opposedReputationChange: 0, bribePaidCredits: 0
  };
  claim.signature = sign(null, canonicalClaimPayload(claim, false, missionOfferVersion(active.offer)), rtseKey).toString('base64');
  const res = await call(pilot, 'POST', '/game/missions/complete', { claim });
  assert.equal(res.statusCode, 200, res.body);
  return { accepted: token, completed: json(res) };
}

describe('a promoted captain\'s quirk (routes)', () => {
  test('the retirement, a login, the loadout and a reissued token all sign it', async () => {
    const { pilot, body } = await promoted(DISCREET);
    const login = await app.inject({
      method: 'POST', url: '/auth/login', headers: attestationHeaders,
      payload: { email: pilot.email, password: PASSWORD, deviceId: 'captain-quirk-device' }
    });
    const loadout = json(await call(pilot, 'GET', '/ship/loadout'));
    const { accepted, completed } = await fly(pilot);
    for (const signed of [
      app.jwt.verify(body.token).ship_attributes, app.jwt.verify(json(login).token).ship_attributes,
      loadout.ship_attributes, app.jwt.verify(accepted).ship_attributes, app.jwt.verify(completed.token).ship_attributes
    ]) {
      assert.equal(signed.covert_exposure_mult, 0.88);
      assert.equal(signed.customs_evasion_mult, 0.9);
    }
  });

  test('mission completion pays and ranks with the captain\'s quirk', async () => {
    assert.equal((await fly((await promoted(CHARMING)).pilot)).completed.grossCredits, 1060);
    const { pilot } = await promoted(CHARMING);
    await addCrew(pilot, { quirkId: CHARMING });
    assert.equal((await fly(pilot)).completed.grossCredits, 1060);
    const discreet = await promoted(DISCREET);
    assert.equal((await fly(discreet.pilot, { faction_id: 'alpha', reputation_change: 20 })).completed.reputation_change, 17);
  });

  test('a Loyalist captain keeps its home faction, at home, elsewhere and without one stored', async () => {
    const gain = async (factionId, { forget = false } = {}) => {
      const { pilot } = await promoted(LOYALIST, { homeFactionId: 'alpha' });
      assert.equal((await captainRow(pilot)).homeFactionId, 'alpha');
      if (forget) await app.prisma.captain.update({ where: { playerId: pilot.id }, data: { homeFactionId: null } });
      return (await fly(pilot, { faction_id: factionId, reputation_change: 20 })).completed.reputation_change;
    };
    assert.equal(await gain('alpha'), 22);
    assert.equal(await gain('beta'), 20);
    assert.equal(await gain('alpha', { forget: true }), 20);
  });

  test('the next captain clears the quirk and home faction, which the retired one keeps', async () => {
    const { pilot } = await promoted(LOYALIST, { homeFactionId: 'alpha' });
    await retire(pilot, { successorType: 'ACADEMY_RECRUIT' });
    const stored = await captainRow(pilot);
    assert.deepEqual([stored.quirkId, stored.homeFactionId], [null, null]);
    const rows = await app.prisma.retiredCaptain.findMany({ where: { playerId: pilot.id }, orderBy: { retiredAt: 'asc' } });
    assert.deepEqual(rows.map((row) => [row.quirkId, row.homeFactionId]), [[null, null], [LOYALIST, 'alpha']]);
  });
});

describe('the captain home faction migration', () => {
  const statements = readFileSync(new URL('../prisma/migrations/20261228000000_captain_home_faction/migration.sql', import.meta.url), 'utf8')
    .replace(/^--.*$/gm, '').split(';').map((statement) => statement.trim()).filter(Boolean);

  test('adds a nullable column to both tables and leaves the captains already there without one', async () => {
    const rollback = new Error('rollback');
    // On stand-in tables in a schema of its own, rolled back: the other test files share the database.
    await assert.rejects(app.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('CREATE SCHEMA captain_home_faction_probe');
      await tx.$executeRawUnsafe('SET LOCAL search_path TO captain_home_faction_probe');
      for (const table of ['Captain', 'RetiredCaptain']) {
        await tx.$executeRawUnsafe(`CREATE TABLE "${table}" ("quirkId" TEXT)`);
        await tx.$executeRawUnsafe(`INSERT INTO "${table}" VALUES ('Q16')`);
      }
      for (const statement of statements) await tx.$executeRawUnsafe(statement);
      for (const table of ['Captain', 'RetiredCaptain']) {
        assert.deepEqual(await tx.$queryRawUnsafe(`SELECT * FROM "${table}"`), [{ quirkId: 'Q16', homeFactionId: null }]);
      }
      throw rollback;
    }), rollback);
  });
});
