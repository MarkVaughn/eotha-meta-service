// What the cards of Charming, Spartan, Perfectionist, Discreet, By-the-Book and Underworld Ties say of payouts,
// reputation and ship attributes (src/config/crew.js QUIRKS).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sign } from 'node:crypto';
import { addCrew, app, call, closeApp, json, newPilot, receiptAtOrigin, rtseKey, signedOffer } from './helpers.js';
import { canonicalClaimPayload } from '../src/lib/mission-claim.js';
import { missionOfferVersion } from '../src/lib/mission-offer.js';
import { computeShipAttributes } from '../src/config/components.js';
import { crewMissionPayoutMult } from '../src/config/crew.js';
import { withCrewReputationBonus } from '../src/lib/reputation.js';

before(async () => { await app.ready(); });
after(closeApp);

const [CHARMING, SPARTAN, PERFECTIONIST, DISCREET, BY_THE_BOOK, UNDERWORLD, NEUTRAL] = ['Q13', 'Q14', 'Q15', 'Q18', 'Q19', 'Q20', 'Q08'];
// A Chef changes no ship attribute, so what moves is the quirk's alone.
const member = (quirkId, overrides = {}) => ({ crewClass: 'CHEF', rank: 'NOVICE', morale: 75, quirkId, homeFactionId: 'independent', ...overrides });
const idle = (quirkId) => [member(quirkId, { morale: 0 }), member(quirkId, { detained: true })];

describe('mission payout quirks (pure)', () => {
  const overt = { covert: false, sponsorFactionId: 'alpha', vip: false };
  const mult = (crew, mission = {}) => crewMissionPayoutMult(crew, { ...overt, ...mission });

  test('Charming raises every completed mission by 6%', () => {
    assert.equal(mult([member(CHARMING)]), 1.06);
    assert.equal(mult([member(CHARMING)], { covert: true, sponsorFactionId: null }), 1.06);
  });

  test('Spartan takes 10% off with VIPs aboard only', () => {
    assert.equal(mult([member(SPARTAN)], { vip: true }), 0.9);
    assert.equal(mult([member(SPARTAN)]), 1);
  });

  test('Underworld Ties raises covert and gamma missions by 12%, once for both', () => {
    assert.equal(mult([member(UNDERWORLD)], { covert: true }), 1.12);
    assert.equal(mult([member(UNDERWORLD)], { sponsorFactionId: 'gamma' }), 1.12);
    assert.equal(mult([member(UNDERWORLD)], { covert: true, sponsorFactionId: 'gamma' }), 1.12);
    assert.equal(mult([member(UNDERWORLD)]), 1);
    assert.equal(mult([member(UNDERWORLD)], { sponsorFactionId: null }), 1);
  });

  test('different quirks multiply, the same quirk counts once, and only working members count', () => {
    assert.equal(mult([member(CHARMING), member(UNDERWORLD)], { covert: true }), 1.06 * 1.12);
    assert.equal(mult([member(CHARMING), member(CHARMING)]), 1.06);
    assert.equal(mult(idle(CHARMING)), 1);
    assert.equal(mult([member(CHARMING, { morale: 1 })]), 1.06);
  });
});

describe('overt reputation quirks (pure)', () => {
  const gain = (crew, delta = 20, options = {}) => withCrewReputationBonus(delta, crew, 'alpha', options);

  test('By-the-Book adds 10% and Discreet takes 15% off, summed', () => {
    assert.equal(gain([member(BY_THE_BOOK)]), 22);
    assert.equal(gain([member(DISCREET)]), 17);
    assert.equal(gain([member(BY_THE_BOOK), member(DISCREET)]), 19);
    assert.equal(gain([member(BY_THE_BOOK), member(BY_THE_BOOK)]), 22);
    assert.equal(gain([member(DISCREET), member('Q08', { crewClass: 'DIPLOMAT', rank: 'MASTER' })], 100), 120);
  });

  test('a covert mission, a loss and a member who is not working change nothing', () => {
    for (const quirkId of [BY_THE_BOOK, DISCREET]) {
      assert.equal(gain([member(quirkId)], 20, { covert: true }), 20);
      assert.equal(gain([member(quirkId)], -20), -20);
      assert.equal(gain(idle(quirkId)), 20);
    }
  });
});

describe('ship attribute quirks', () => {
  const attrs = (crew) => computeShipAttributes([], 0, [], crew);

  test('Perfectionist tunes 10 Hz wider from 88 morale, once', () => {
    const tolerance = (crew) => attrs(crew).tuning_tolerance_hz;
    assert.equal(tolerance([member(PERFECTIONIST, { morale: 87 })]), 100);
    assert.equal(tolerance([member(PERFECTIONIST, { morale: 88 })]), 110);
    assert.equal(tolerance([member(PERFECTIONIST, { morale: 90 }), member(PERFECTIONIST, { morale: 95 })]), 110);
    assert.equal(tolerance([member(PERFECTIONIST, { morale: 95, detained: true })]), 100);
  });

  test('Discreet slows covert exposure by 12%, beside a Comms Officer', () => {
    assert.equal(attrs([member(DISCREET)]).covert_exposure_mult, 0.88);
    assert.equal(attrs([member(DISCREET), member(DISCREET)]).covert_exposure_mult, 0.88);
    assert.equal(attrs([member(DISCREET), member(NEUTRAL, { crewClass: 'COMMS_OFFICER', rank: 'ADEPT' })]).covert_exposure_mult, 0.6864);
    for (const crew of idle(DISCREET)) assert.equal(attrs([crew]).covert_exposure_mult, 1);
  });

  test('By-the-Book and Underworld Ties move the citadel inspection multiplier', () => {
    const citadel = (crew) => attrs(crew).citadel_inspection_mult;
    assert.equal(citadel([]), 1);
    assert.equal(citadel([member(BY_THE_BOOK)]), 0.85);
    assert.equal(citadel([member(UNDERWORLD)]), 1.12);
    assert.equal(citadel([member(BY_THE_BOOK), member(UNDERWORLD)]), 0.952);
    assert.equal(citadel([member(UNDERWORLD), member(UNDERWORLD)]), 1.12);
    for (const crew of [...idle(BY_THE_BOOK), ...idle(UNDERWORLD)]) assert.equal(citadel([crew]), 1);
  });

  test('the loadout and its token carry citadel_inspection_mult', async () => {
    const pilot = await newPilot('Lawful');
    await addCrew(pilot, { quirkId: BY_THE_BOOK });
    const res = await call(pilot, 'GET', '/ship/loadout');
    assert.equal(json(res).ship_attributes.citadel_inspection_mult, 0.85);
    const reissued = await call(pilot, 'POST', '/game/missions/accept', heldBody(pilot, signedOffer(pilot)));
    assert.equal(app.jwt.verify(json(reissued).token).ship_attributes.citadel_inspection_mult, 0.85);
  });

  test('the catalog shows each effect', async () => {
    const pilot = await newPilot('Reader');
    const quirks = json(await call(pilot, 'GET', '/game/catalog')).crew.quirks;
    const of = (id) => quirks.find((q) => q.id === id);
    assert.equal(of(CHARMING).missionPayoutMult, 1.06);
    assert.equal(of(SPARTAN).vipPassagePayoutMult, 0.9);
    assert.equal(of(PERFECTIONIST).inspiredTuningToleranceHz, 10);
    assert.equal(of(PERFECTIONIST).lateMoralePenalty, undefined);
    assert.deepEqual([of(DISCREET).covertExposureMult, of(DISCREET).overtReputationBonus], [0.88, -0.15]);
    assert.deepEqual([of(BY_THE_BOOK).citadelInspectionMult, of(BY_THE_BOOK).overtReputationBonus], [0.85, 0.1]);
    assert.deepEqual([of(UNDERWORLD).covertGammaPayoutMult, of(UNDERWORLD).citadelInspectionMult], [1.12, 1.12]);
  });
});

const heldBody = (pilot, offer) => ({ offer, dockedReceipt: receiptAtOrigin(pilot, offer) });

// Accepts and completes `offer`, paid at its reward, and answers the completion.
async function fly(pilot, offer) {
  const held = await call(pilot, 'POST', '/game/missions/accept', heldBody(pilot, offer));
  assert.equal(held.statusCode, 200, held.body);
  const { active } = json(held);
  const claim = {
    missionId: active.mission_id, playerShipId: pilot.id, destinationStationId: active.offer.destination_station_id,
    acceptedAtMs: active.accepted_at_ms, completedAtMs: active.accepted_at_ms + 60_000, durationTakenMs: 60_000,
    rewardCredits: active.offer.reward_credits, reputationChange: active.offer.reputation_change,
    wasDetected: false, exposureScoreMilli: 0, opposedReputationChange: 0, bribePaidCredits: 0
  };
  claim.signature = sign(null, canonicalClaimPayload(claim, false, missionOfferVersion(active.offer)), rtseKey).toString('base64');
  const res = await call(pilot, 'POST', '/game/missions/complete', { claim });
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
}

describe('quirks on a completed mission', () => {
  const offer = (pilot, overrides = {}) => signedOffer(pilot, { reward_credits: 1000, required_berths: 1, ...overrides });
  const escort = { visibility: 'MISSION_VISIBILITY_OVERT', archetype: 'MISSION_ARCHETYPE_DIPLOMAT_ESCORT' };
  const paid = async (quirkIds, overrides) => {
    const pilot = await newPilot('Payout');
    for (const quirkId of quirkIds) await addCrew(pilot, { quirkId });
    return (await fly(pilot, offer(pilot, overrides))).grossCredits;
  };

  test('the gross reward is raised or cut before the crew take their share', async () => {
    assert.equal(await paid([CHARMING]), 1060);
    assert.equal(await paid([SPARTAN]), 1000);
    assert.equal(await paid([SPARTAN], escort), 900);
    assert.equal(await paid([SPARTAN, CHARMING], escort), 954);
    assert.equal(await paid([UNDERWORLD]), 1000);
    assert.equal(await paid([UNDERWORLD, CHARMING], { faction_id: 'gamma' }), 1187);
  });

  test('a pilot quirk multiplies with them, rounded once', async () => {
    const pilot = await newPilot('Lifeboat');
    await addCrew(pilot, { quirkId: CHARMING });
    await app.prisma.captain.updateMany({ where: { playerId: pilot.id }, data: { quirkId: 'PQ_LIFEBOAT_HAND' } });
    // 990 x 1.06 x 1.15 = 1206.81; rounding after each would give 1206.
    assert.equal((await fly(pilot, offer(pilot, { reward_credits: 990 }))).grossCredits, 1207);
  });

  test('By-the-Book and Discreet move the reputation an overt mission pays', async () => {
    for (const [quirkId, expected] of [[BY_THE_BOOK, 22], [DISCREET, 17]]) {
      const pilot = await newPilot('Standing');
      await addCrew(pilot, { quirkId });
      assert.equal((await fly(pilot, offer(pilot, { faction_id: 'alpha', reputation_change: 20 }))).reputation_change, expected);
    }
  });
});
