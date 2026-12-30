// The captain skills the meta-service applies at settlement (SKILL_TERMS, src/config/pilot-quirks.js), each with and
// without it: the mission payouts, standing, slots and cooldown. Chart sales, ore sales, expeditions and Master hires are
// tested beside their routes.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, sign } from 'node:crypto';
import { addCrew, app, call, closeApp, dockedReceipt, giveSkills, json, newPilot, receiptAtOrigin, rtseKey, signedOffer } from './helpers.js';
import { canonicalClaimPayload } from '../src/lib/mission-claim.js';
import { missionOfferVersion } from '../src/lib/mission-offer.js';
import { MISSION_COOLDOWN_MS, MISSION_LIMITS, missionLimits, underMissionLimit } from '../src/config/missions.js';
import { SKILL_TERMS, quirkMult, quirkSum } from '../src/config/pilot-quirks.js';
import { LEVEL_XP, TRAITS } from '../src/config/captain.js';

const RESEARCH = 'MISSION_TYPE_RESEARCH';
const GATHER = 'MISSION_TYPE_GATHER';
const research = (pilot, fields = {}) => signedOffer(pilot, { type: RESEARCH, required_berths: 0, ...fields });
const gather = (pilot, fields = {}) => signedOffer(pilot, {
  type: GATHER, required_berths: 0, resource_type: 'ORDNANCE', min_grade: 1, quantity_m3: 1, source_body_id: randomUUID(),
  source_system_h3: '8828308281fffff', source_node_h3: '8c28308281001ff', source_lat: 37.5, source_lng: -122.5, ...fields
});
const covert = (pilot, fields = {}) => signedOffer(pilot, {
  visibility: 'MISSION_VISIBILITY_COVERT', archetype: 'MISSION_ARCHETYPE_SABOTEUR_INSERTION', faction_id: 'alpha',
  reputation_change: 20, opposed_faction_id: 'beta', opposed_reputation_change: -20, clandestine_bonus_credits: 625,
  carries_contraband_or_operative: true, ...fields
});

const accept = (pilot, offer) => call(pilot, 'POST', '/game/missions/accept', { offer, dockedReceipt: receiptAtOrigin(pilot, offer) });
const active = async (pilot) => json(await call(pilot, 'GET', '/game/missions/active'));

async function take(pilot, offer) {
  const res = await accept(pilot, offer);
  assert.equal(res.statusCode, 200, res.body);
  return json(res).active;
}

// Accepts `offer` and completes it with the engine's claim: the offered pay and standing unless `fields` say otherwise.
async function fly(pilot, offer, fields = {}) {
  const mission = await take(pilot, offer);
  const isGather = offer.type === GATHER;
  let cargo = {};
  if (isGather) {
    const lease = json(await call(pilot, 'POST', '/game/cargo/lease')).cargo;
    cargo = { leaseId: lease.lease_id, sessionId: randomUUID(), cargoSeq: 1, remaining: [] };
  }
  const claim = {
    missionId: mission.mission_id, playerShipId: pilot.id, destinationStationId: offer.destination_station_id,
    acceptedAtMs: mission.accepted_at_ms, completedAtMs: mission.accepted_at_ms + 1000, durationTakenMs: 1000,
    rewardCredits: offer.reward_credits, reputationChange: offer.reputation_change,
    wasDetected: false, exposureScoreMilli: offer.visibility ? 22000 : 0, opposedReputationChange: 0, bribePaidCredits: 0,
    ...cargo, ...fields
  };
  claim.signature = sign(null, canonicalClaimPayload(claim, isGather, missionOfferVersion(offer)), rtseKey).toString('base64');
  const res = await call(pilot, 'POST', '/game/missions/complete', { claim });
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
}

// A new pilot whose captain has unlocked `skills` and, when given, rolled the pilot quirk `quirkId`.
async function pilotWith(skills = [], quirkId = null) {
  const pilot = await newPilot();
  await giveSkills(pilot, skills, quirkId);
  return pilot;
}

// The pay of `offer`(pilot) flown with `fields`, without and with `skills`.
async function payouts(skills, offer, fields) {
  const without = await pilotWith();
  const withSkill = await pilotWith(skills);
  return [(await fly(without, offer(without), fields)).payout, (await fly(withSkill, offer(withSkill), fields)).payout];
}

describe('captain skills', () => {
  before(async () => { await app.ready(); });
  after(async () => { await closeApp(); });

  test('every skill with terms is a trait, and combines with a quirk on the same term by multiplying', () => {
    for (const id of Object.keys(SKILL_TERMS)) assert.ok(Object.hasOwn(TRAITS, id), id);
    assert.equal(quirkMult(['S4_DEEP_SURVEYOR', 'PQ_CHART_KEEPER'], 'chartPayoutMult'), 1.25 * 1.15);
    assert.equal(quirkMult(['S5_PROSPECTOR_EYE', 'PQ_SHREWD_FACTOR'], 'oreSaleMult'), 1.15 * 1.06);
    assert.equal(quirkSum(['S6_ASTROGATOR_PRIME'], 'sharedMissionSlots'), 1);
    assert.equal(quirkSum([], 'sharedMissionSlots'), 0);
  });

  test('H5 Dead Reckoning signs its mission time and speed bonus terms from the unlock until the captain is replaced', async () => {
    const terms = (attributes) => [attributes.mission_time_mult, attributes.speed_bonus_threshold];
    const signed = (token) => app.jwt.verify(token).ship_attributes;
    const assertUnset = (attributes) => {
      assert.equal('mission_time_mult' in attributes, false);
      assert.equal('speed_bonus_threshold' in attributes, false);
    };
    // Level 8: points for the skill and its two prerequisites, and an honorable retirement.
    const pilot = await pilotWith(['H1_TRIM_THRUSTERS', 'H2_HARBOR_PILOT']);
    await app.prisma.captain.update({ where: { playerId: pilot.id }, data: { xp: LEVEL_XP[7], level: 8 } });
    assertUnset(json(await call(pilot, 'GET', '/ship/loadout')).ship_attributes);

    const unlock = await call(pilot, 'POST', '/game/captain/trait', { traitId: 'H5_DEAD_RECKONING', dockedReceipt: dockedReceipt(pilot) });
    assert.equal(unlock.statusCode, 200, unlock.body);
    assert.deepEqual(terms(json(unlock).ship_attributes), [1.15, 0.55]);
    assert.deepEqual(terms(signed(json(unlock).token)), [1.15, 0.55]);
    assert.deepEqual(terms(json(await call(pilot, 'GET', '/ship/loadout')).ship_attributes), [1.15, 0.55]);

    const retired = await call(pilot, 'POST', '/game/captain/retire', { successorType: 'ACADEMY_RECRUIT', dockedReceipt: dockedReceipt(pilot) });
    assert.equal(retired.statusCode, 200, retired.body);
    assertUnset(json(retired).ship_attributes);
    assertUnset(signed(json(retired).token));
  });

  test('a gather pays XP on its route whether or not Dead Reckoning scaled the signed time limit', async () => {
    // 150 + 60 x route, and x 1.25 rounded down for the speed bonus; the limit is route x 5 min + 5 min, x 1.15 with the skill.
    for (const [hexes, plainXp, speedXp] of [[1, 210, 262], [6, 510, 637], [13, 930, 1162], [19, 1290, 1612]]) {
      for (const stepMs of [300_000, 345_000]) {
        for (const [rewardCredits, xp] of [[2500, plainXp], [3000, speedXp]]) {
          const pilot = await pilotWith(stepMs === 345_000 ? ['H5_DEAD_RECKONING'] : []);
          const member = await addCrew(pilot, { crewClass: 'ENGINEER', quirkId: 'Q02' });
          const body = await fly(pilot, gather(pilot, { duration_limit_ms: (hexes + 1) * stepMs }), { rewardCredits });
          const { seniorityXp } = await app.prisma.crewMember.findUnique({ where: { id: member.id } });
          assert.deepEqual([body.xpGained, seniorityXp], [xp, xp], `${hexes} hexes, ${stepMs} ms steps, paid ${rewardCredits}`);
        }
      }
    }
  });

  test('S4 Deep Surveyor pays research and charting missions 25% more, and no other mission', async () => {
    const skill = ['S4_DEEP_SURVEYOR'];
    assert.deepEqual(await payouts(skill, research), [2500, 3125]);
    assert.deepEqual(await payouts(skill, (pilot) => research(pilot, { type: 'MISSION_TYPE_CHARTING' })), [2500, 3125]);
    assert.deepEqual(await payouts(skill, (pilot) => signedOffer(pilot)), [2500, 2500]);
  });

  test('H4 Modular Cabins pays passenger missions 10% more, and no other mission', async () => {
    const skill = ['H4_MODULAR_CABINS'];
    assert.deepEqual(await payouts(skill, (pilot) => signedOffer(pilot)), [2500, 2750]);
    assert.deepEqual(await payouts(skill, research), [2500, 2500]);
  });

  test('S5 Prospector\'s Eye pays gather missions 20% more, and no other mission', async () => {
    const skill = ['S5_PROSPECTOR_EYE'];
    assert.deepEqual(await payouts(skill, gather), [2500, 3000]);
    assert.deepEqual(await payouts(skill, research), [2500, 2500]);
  });

  test('C6 Shadow Broker pays covert missions 20% more of what the engine signed, clean bonus included', async () => {
    const skill = ['C6_SHADOW_BROKER'];
    assert.deepEqual(await payouts(skill, covert, { rewardCredits: 3125 }), [3125, 3750]);
    assert.deepEqual(await payouts(skill, covert, { wasDetected: true, opposedReputationChange: -20 }), [2500, 3000]);
    assert.deepEqual(await payouts(skill, (pilot) => signedOffer(pilot)), [2500, 2500]);
  });

  test('a covert research mission takes both Shadow Broker and Deep Surveyor', async () => {
    const pilot = await pilotWith(['C6_SHADOW_BROKER', 'S4_DEEP_SURVEYOR']);
    const body = await fly(pilot, covert(pilot, { type: RESEARCH, required_berths: 0 }), { rewardCredits: 3125 });
    assert.equal(body.payout, 4688); // 3125 x 1.2 x 1.25 = 4687.5
    assert.equal(body.credits, 4688);
  });

  test('C4 Faction Envoy raises an overt gain by 50%, on top of Good Neighbor', async () => {
    const overt = (pilot) => signedOffer(pilot, { faction_id: 'alpha', reputation_change: 20 });
    for (const [skills, quirkId, gain] of [
      [[], null, 20],
      [['C4_FACTION_ENVOY'], null, 30],
      [['C4_FACTION_ENVOY'], 'PQ_GOOD_NEIGHBOR', 35] // 20 x 1.5 x 1.15 = 34.5
    ]) {
      const pilot = await pilotWith(skills, quirkId);
      const body = await fly(pilot, overt(pilot));
      assert.equal(body.reputation_change, gain);
      assert.equal(body.standings.alpha, gain);
    }
  });

  test('C4 Faction Envoy raises a covert gain too and leaves the rival\'s loss', async () => {
    for (const [skills, gain] of [[[], 20], [['C4_FACTION_ENVOY'], 30]]) {
      const pilot = await pilotWith(skills);
      const body = await fly(pilot, covert(pilot), { wasDetected: true, opposedReputationChange: -20 });
      assert.equal(body.reputation_change, gain);
      assert.deepEqual([body.standings.alpha, body.standings.beta], [gain, -20]);
    }
  });

  test('S6 Astrogator Prime adds one research slot or one gather slot, not one of each', async () => {
    assert.deepEqual(missionLimits([], 0), MISSION_LIMITS);
    assert.equal(underMissionLimit([{ type: GATHER }], GATHER), false);
    assert.equal(underMissionLimit([{ type: GATHER }], GATHER, 1), true);

    const pilot = await pilotWith(['S6_ASTROGATOR_PRIME']);
    const limits = async () => {
      const { limits: held } = await active(pilot);
      return [held[RESEARCH], held[GATHER], held.MISSION_TYPE_PASSAGE];
    };
    const refused = async (offer, limit) => {
      const res = await accept(pilot, offer);
      assert.equal(res.statusCode, 409, res.body);
      assert.deepEqual([json(res).code, json(res).limit], ['mission_limit_reached', limit]);
    };
    assert.deepEqual(await limits(), [4, 2, 1]);
    for (let i = 0; i < 4; i += 1) await take(pilot, research(pilot));
    assert.deepEqual(await limits(), [4, 1, 1]);
    await refused(research(pilot), 4);
    await take(pilot, gather(pilot));
    await refused(gather(pilot), 1);

    const gatherer = await pilotWith(['S6_ASTROGATOR_PRIME']);
    await take(gatherer, gather(gatherer));
    await take(gatherer, gather(gatherer));
    assert.deepEqual([(await active(gatherer)).limits[RESEARCH], (await active(gatherer)).limits[GATHER]], [3, 2]);
    for (let i = 0; i < 3; i += 1) await take(gatherer, research(gatherer));
    const fourth = await accept(gatherer, research(gatherer));
    assert.deepEqual([fourth.statusCode, json(fourth).limit], [409, 3]);

    const plain = await pilotWith();
    assert.deepEqual((await active(plain)).limits, MISSION_LIMITS);
    await take(plain, gather(plain));
    assert.equal((await accept(plain, gather(plain))).statusCode, 409);
  });

  test('S6 Astrogator Prime shortens the station cooldown by 35%, on top of Hot Berth', async () => {
    for (const [skills, quirkId, share] of [
      [[], null, 1],
      [['S6_ASTROGATOR_PRIME'], null, 0.65],
      [['S6_ASTROGATOR_PRIME'], 'PQ_HOT_BERTH', 0.52]
    ]) {
      const pilot = await pilotWith(skills, quirkId);
      const offer = signedOffer(pilot);
      await fly(pilot, offer);
      const row = await app.prisma.missionCooldown.findUnique({
        where: { playerId_originStationId: { playerId: pilot.id, originStationId: offer.origin_station_id } }
      });
      assert.equal(row.availableAt.getTime() - row.completedAt.getTime(), Math.round(MISSION_COOLDOWN_MS * share));
    }
  });
});
