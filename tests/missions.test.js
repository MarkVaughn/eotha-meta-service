import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, randomUUID, sign } from 'node:crypto';
import {
  addCrew,
  app,
  call,
  closeApp,
  credits,
  dockedReceipt,
  json,
  loginKey,
  newPilot,
  receiptAtOrigin,
  rtseKey,
  setCredits,
  signedOffer
} from './helpers.js';
import { canonicalClaimPayload } from '../src/lib/mission-claim.js';
import { DOCKED_RECEIPT_TTL_MS } from '../src/config/docking.js';
import { canonicalMissionOfferPayload, verifyMissionOffer } from '../src/lib/mission-offer.js';
import { maxRewardCredits, underMissionLimit } from '../src/config/missions.js';

// The fixed vector from eotha-contracts `scripts/check-mission-offer-vector.js`: Ed25519 seed [7; 32],
// the seed the RTSE verifier tests use.
const VECTOR_SIGNATURE =
  '2Zz1XMEu1YphTWnrV6Q8Q+T7vL/xK9svJUul8aedRqKQjUIk9/XYlvqUdeHfzhCZn7KO0vDjk6lbViu7WX7zAg==';
const VECTOR_PREFIX = '454f5448415f4d495353494f4e5f4f464645525f5631' + '07000000' + '70696c6f742d31' + 'c0164230a1010000';
const vectorOffer = () => ({
  pilot_id: 'pilot-1',
  offered_at_ms: 1791811000000,
  mission_id: '07070707-0707-4707-8707-070707070707',
  type: 'MISSION_TYPE_PASSAGE',
  title: 'Passage to SYS-3082A9 I Station in SYS-3082A9 System',
  description: 'Ferry 2 passengers.',
  origin_station_id: '2fe1f208-c003-44c5-929e-1b020d5a2e47',
  origin_system_h3: '8828308283fffff',
  destination_station_id: '3536a1db-5599-4b6f-bde9-d48524d31061',
  destination_system_h3: '88283082a9fffff',
  destination_node_h3: '8c283082a9001ff',
  destination_lat: 37.78125,
  destination_lng: -122.40625,
  distance_hexes: 2,
  required_berths: 2,
  duration_limit_ms: 600000,
  reward_credits: 2500,
  reputation_change: 5,
  faction_id: 'faction-high',
  expires_at_ms: 1791812800000,
  signature: VECTOR_SIGNATURE
});
const vectorKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
  format: 'der',
  type: 'pkcs8'
});

// The next double above `x` (one ulp up).
function nextUp(x) {
  const buf = Buffer.alloc(8);
  buf.writeDoubleLE(x);
  buf.writeBigUInt64LE(buf.readBigUInt64LE() + 1n);
  return buf.readDoubleLE();
}

describe('mission offer verifier', () => {
  test('canonical payload and signature match the eotha-contracts vector', () => {
    const payload = canonicalMissionOfferPayload(vectorOffer());
    assert.equal(payload.length, 369);
    assert.equal(payload.subarray(0, VECTOR_PREFIX.length / 2).toString('hex'), VECTOR_PREFIX);
    assert.equal(sign(null, payload, vectorKey).toString('base64'), VECTOR_SIGNATURE);
    assert.equal(verifyMissionOffer(vectorOffer(), createPublicKey(vectorKey)), true);
    // The JSON a client relays carries the same bits.
    assert.equal(verifyMissionOffer(JSON.parse(JSON.stringify(vectorOffer())), createPublicKey(vectorKey)), true);
  });

  test('changing any signed field breaks verification, a coordinate by one ulp included', () => {
    const publicKey = createPublicKey(vectorKey);
    const changes = {
      pilot_id: 'pilot-2',
      offered_at_ms: 1791811000001,
      mission_id: '07070707-0707-4707-8707-070707070708',
      type: 'MISSION_TYPE_RESEARCH',
      title: 'Passage elsewhere',
      description: 'Ferry 3 passengers.',
      origin_station_id: '2fe1f208-c003-44c5-929e-1b020d5a2e48',
      origin_system_h3: '8828308285fffff',
      destination_station_id: '3536a1db-5599-4b6f-bde9-d48524d31062',
      destination_system_h3: '88283082abfffff',
      destination_node_h3: '8c283082a9003ff',
      destination_lat: nextUp(37.78125),
      destination_lng: nextUp(-122.40625),
      distance_hexes: 3,
      required_berths: 1,
      duration_limit_ms: 600001,
      reward_credits: 2501,
      reputation_change: 6,
      faction_id: 'faction-low',
      expires_at_ms: 1791812800001
    };
    assert.deepEqual(Object.keys(changes).sort(), Object.keys(vectorOffer()).filter((k) => k !== 'signature').sort());
    for (const [field, value] of Object.entries(changes)) {
      assert.equal(verifyMissionOffer({ ...vectorOffer(), [field]: value }, publicKey), false, field);
    }
  });

  test('never throws on malformed input', () => {
    const publicKey = createPublicKey(vectorKey);
    const good = vectorOffer();
    for (const bad of [
      undefined, null, {}, { ...good, signature: undefined }, { ...good, signature: 'AAAA' },
      { ...good, type: 'MISSION_TYPE_UNSPECIFIED' }, { ...good, type: 7 }, { ...good, title: undefined },
      { ...good, destination_lat: '37.78125' }, { ...good, distance_hexes: -1 }, { ...good, expires_at_ms: 'soon' },
      { ...good, reputation_change: 2 ** 31 }
    ]) {
      assert.equal(verifyMissionOffer(bad, publicKey), false);
    }
    assert.equal(verifyMissionOffer(good, null), false);
  });

  test('an offer signed by the login key never verifies against the claim key', () => {
    assert.equal(verifyMissionOffer(signedOffer('pilot-1', {}, loginKey), app.claimKey.key), false);
  });

  test('the test helper signs exactly what the verifier checks', () => {
    assert.equal(verifyMissionOffer(signedOffer('pilot-1'), app.claimKey.key), true);
    assert.equal(verifyMissionOffer(signedOffer('pilot-1', { type: 'MISSION_TYPE_RESEARCH', required_berths: 0 }), app.claimKey.key), true);
  });
});

// `offer` defaults to a fresh two-passenger passage for `pilot`, `receipt` to one at its origin.
const accept = (pilot, offer = signedOffer(pilot), receipt = receiptAtOrigin(pilot, offer)) =>
  call(pilot, 'POST', '/game/missions/accept', receipt === null ? { offer } : { offer, dockedReceipt: receipt });

async function acceptOk(pilot, offer = signedOffer(pilot)) {
  const res = await accept(pilot, offer);
  assert.equal(res.statusCode, 200, res.body);
  return json(res).active;
}

// Written out rather than imported, so a cap removed or changed in the table fails these tests.
const LIMITS = {
  MISSION_TYPE_PASSAGE: 1, MISSION_TYPE_RESEARCH: 3, MISSION_TYPE_GATHER: 1, MISSION_TYPE_CHARTING: 1, MISSION_TYPE_CONVOY_ESCORT: 1,
  MISSION_TYPE_BOUNTY: 1, MISSION_TYPE_RESCUE_PASSAGE: 1
};
// The abandon terms GET /missions/active states, written out for the same reason.
const MIN_MS = 60_000;
const ABANDON_TABLE = {
  by_type: {
    MISSION_TYPE_PASSAGE: { reputation_change: -2, cooldown_ms: 5 * MIN_MS },
    MISSION_TYPE_RESEARCH: { reputation_change: -8, cooldown_ms: 15 * MIN_MS },
    MISSION_TYPE_GATHER: { reputation_change: -10, cooldown_ms: 20 * MIN_MS },
    MISSION_TYPE_CHARTING: { reputation_change: -8, cooldown_ms: 15 * MIN_MS },
    MISSION_TYPE_CONVOY_ESCORT: { reputation_change: -8, cooldown_ms: 15 * MIN_MS },
    MISSION_TYPE_BOUNTY: { reputation_change: -8, cooldown_ms: 15 * MIN_MS },
    MISSION_TYPE_RESCUE_PASSAGE: { reputation_change: 0, cooldown_ms: 0 }
  },
  passage_away_from_origin: { outcome: 'MISSION_ABANDON_OUTCOME_HOSTAGE', reputation_change: 0, cooldown_ms: 0 },
  hostage_penalty: {
    base_penalty: { DISEMBARK_PLACE_DESTINATION: 10, DISEMBARK_PLACE_ORIGIN: 12, DISEMBARK_PLACE_ELSEWHERE: 20 },
    minutes_per_point: 2,
    time_penalty_cap: 60
  }
};
const CANCELLED = 'MISSION_ABANDON_OUTCOME_CANCELLED';
const HOSTAGE = 'MISSION_ABANDON_OUTCOME_HOSTAGE';
const terms = (outcome, reputationChange, cooldownMs) => ({ outcome, reputation_change: reputationChange, cooldown_ms: cooldownMs });
// The free cancel stated for a mission just accepted, and for one with none to use.
const freeUntil = (active) => ({ available: true, ends_at_ms: active.accepted_at_ms + 2 * MIN_MS });
const NOT_FREE = { available: false, ends_at_ms: 0 };
// The terms stated for a default two-passenger passage sponsored by `independent`.
const passageTerms = (active, freeCancel = freeUntil(active)) => ({
  mission_id: active.mission_id,
  faction_id: 'independent',
  at_origin: terms(CANCELLED, -2, 5 * MIN_MS),
  away_from_origin: terms(HOSTAGE, 0, 0),
  free_cancel: freeCancel
});
const abandonTerms = (missions = []) => ({ ...ABANDON_TABLE, missions });
const NO_MISSIONS = { missions: [], limits: LIMITS, abandon_terms: abandonTerms(), active: null, standings: {}, completed_mission_ids: [] };
const heldBody = (active) =>
  ({ ...NO_MISSIONS, missions: [active], abandon_terms: abandonTerms([passageTerms(active)]), active });

const activeMission = async (pilot) => json(await call(pilot, 'GET', '/game/missions/active')).active;
const activeIds = async (pilot) => json(await call(pilot, 'GET', '/game/missions/active')).missions.map((m) => m.mission_id);
const research = (pilot, overrides = {}) => signedOffer(pilot, { type: 'MISSION_TYPE_RESEARCH', required_berths: 0, ...overrides });
const abandon = (pilot, missionId) =>
  call(pilot, 'POST', '/game/missions/abandon', missionId === undefined ? undefined : { missionId });
// Abandons the pilot's one held mission while docked at its origin, where a passage's party steps off.
const abandonAtOrigin = (pilot, offer) =>
  call(pilot, 'POST', '/game/missions/abandon', { dockedReceipt: receiptAtOrigin(pilot, offer) });
const aboard = async (pilot) => json(await call(pilot, 'GET', '/ship/loadout')).ship_attributes.passengers_aboard;
const tokenAboard = (res) => app.jwt.verify(json(res).token).ship_attributes.passengers_aboard;
const cooldown = async (pilot, originId) => json(await call(pilot, 'GET', `/game/missions/cooldown?originId=${originId}`));
// The stored count, which the attributes would clamp into range on the way out.
const storedAboard = async (pilot) =>
  (await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id } })).passengersAboard;
const setAboard = (pilot, passengersAboard) =>
  app.prisma.spaceship.updateMany({ where: { playerId: pilot.id }, data: { passengersAboard } });

function signedClaim(pilot, active, overrides = {}, key = rtseKey) {
  const claim = {
    missionId: active.mission_id,
    playerShipId: pilot.id,
    destinationStationId: active.offer.destination_station_id,
    acceptedAtMs: active.accepted_at_ms,
    completedAtMs: active.accepted_at_ms + 60_000,
    rewardCredits: active.offer.reward_credits + 10,
    reputationChange: active.offer.reputation_change,
    ...overrides
  };
  claim.durationTakenMs = overrides.durationTakenMs ?? claim.completedAtMs - claim.acceptedAtMs;
  claim.signature = sign(null, canonicalClaimPayload(claim), key).toString('base64');
  return claim;
}

const complete = (pilot, claim) => call(pilot, 'POST', '/game/missions/complete', { claim });

const standings = async (pilot) => json(await call(pilot, 'GET', '/game/missions/active')).standings;
const setStanding = (pilot, factionId, standing) =>
  app.prisma.playerReputation.upsert({
    where: { playerId_factionId: { playerId: pilot.id, factionId } },
    update: { standing },
    create: { playerId: pilot.id, factionId, standing }
  });
const abandonRows = (pilot) => app.prisma.abandonedMission.findMany({ where: { playerId: pilot.id } });
// Fits the pilot's ship with WEAPONS at `tier` and `healthPct`. A new ship has none, and a convoy escort or a bounty
// is refused to a ship without working weapons.
async function fitWeapons(pilot, { tier = 1, healthPct = 100 } = {}) {
  await call(pilot, 'GET', '/ship/loadout'); // creates the ship row
  await app.prisma.shipComponentRecord.updateMany({ where: { spaceship: { playerId: pilot.id }, type: 'WEAPONS' }, data: { tier, healthPct } });
}
// A pilot whose ship is fitted with working tier 1 weapons.
async function armedPilot() {
  const pilot = await newPilot();
  await fitWeapons(pilot);
  return pilot;
}
// Moves a held mission's acceptance `agoMs` into the past, so a claim completed by now can be late.
async function acceptedAgo(pilot, active, agoMs) {
  const acceptedAt = new Date(Date.now() - agoMs);
  await app.prisma.playerMission.updateMany({ where: { playerId: pilot.id, missionId: active.mission_id }, data: { acceptedAt } });
  return { ...active, accepted_at_ms: acceptedAt.getTime(), deadline_ms: acceptedAt.getTime() + active.offer.duration_limit_ms };
}

describe('engine-signed missions', () => {
  before(async () => { await app.ready(); });
  after(async () => { await closeApp(); });

  test('requires authentication', async () => {
    const offer = signedOffer(randomUUID());
    assert.equal((await app.inject({ method: 'GET', url: `/game/missions/cooldown?originId=${offer.origin_station_id}` })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/game/missions/accept', payload: { offer } })).statusCode, 401);
  });

  test('the service no longer builds boards: GET /game/missions/available is gone', async () => {
    const pilot = await newPilot();
    const res = await call(pilot, 'GET', '/game/missions/available?stationId=2fe1f208-c003-44c5-929e-1b020d5a2e47&systemH3=8828308283fffff');
    assert.equal(res.statusCode, 404);
  });

  describe('accept', () => {
    test('stores the engine offer, boards its passengers and reissues the token', async () => {
      const pilot = await newPilot();
      assert.deepEqual(json(await call(pilot, 'GET', '/game/missions/active')), NO_MISSIONS);
      const offer = signedOffer(pilot);

      const res = await accept(pilot, offer);
      assert.equal(res.statusCode, 200, res.body);
      const { active } = json(res);
      assert.equal(active.mission_id, offer.mission_id);
      assert.equal(active.player_ship_id, pilot.id);
      assert.deepEqual(active.offer, offer);
      assert.ok(active.accepted_at_ms >= offer.offered_at_ms && active.accepted_at_ms <= Date.now());
      assert.equal(active.deadline_ms, active.accepted_at_ms + offer.duration_limit_ms);
      assert.equal(active.is_completed, false);

      // Boarded in the database and in the token the engine reads.
      assert.equal(tokenAboard(res), 2);
      assert.equal(await aboard(pilot), 2);

      // The stored offer comes back bit for bit, coordinates and signature included: the engine
      // verifies its own signature over it when the pilot claims the mission.
      const stored = await activeMission(pilot);
      assert.deepEqual(stored, active);
      assert.equal(verifyMissionOffer(stored.offer, app.claimKey.key), true);
      assert.deepEqual(json(await call(pilot, 'GET', '/game/missions/active')), heldBody(active));
    });

    test('a row whose JSON coordinates Prisma 6 moved is still served exactly as signed', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot);
      await acceptOk(pilot, offer);
      const row = await app.prisma.playerMission.findFirst({ where: { playerId: pilot.id } });
      // Prisma 6 could store a coordinate an ulp off, and such rows outlive the upgrade.
      const moved = { ...row.offer, destination_lat: nextUp(offer.destination_lat), destination_lng: nextUp(offer.destination_lng) };
      await app.prisma.playerMission.update({ where: { id: row.id }, data: { offer: moved } });
      const stored = await activeMission(pilot);
      assert.equal(stored.offer.destination_lat, offer.destination_lat);
      assert.equal(stored.offer.destination_lng, offer.destination_lng);
      assert.equal(verifyMissionOffer(stored.offer, app.claimKey.key), true);
    });

    test('proto-JSON offers are accepted: zero fields omitted, 64-bit integers as strings', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot, { type: 'MISSION_TYPE_RESEARCH', required_berths: 0, reputation_change: 0 });
      const { required_berths, reputation_change, ...wire } = offer;
      for (const field of ['offered_at_ms', 'expires_at_ms', 'duration_limit_ms', 'reward_credits']) wire[field] = String(offer[field]);

      const active = await acceptOk(pilot, wire);
      assert.deepEqual(active.offer, offer);
      assert.equal(await aboard(pilot), 0); // a survey boards no one
    });

    test('fields the engine did not sign are dropped, not stored', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot);
      const active = await acceptOk(pilot, { ...offer, bonus_credits: 1_000_000 });
      assert.equal('bonus_credits' in active.offer, false);
      assert.equal('bonus_credits' in (await activeMission(pilot)).offer, false);
    });

    test('a tampered offer is refused with mission_offer_invalid and changes nothing', async () => {
      const pilot = await newPilot();
      for (const change of [{ reward_credits: 1_000_000 }, { required_berths: 1 }, { duration_limit_ms: 6_000_000 }, { destination_lat: 'next ulp' }]) {
        const offer = signedOffer(pilot);
        if (change.destination_lat) change.destination_lat = nextUp(offer.destination_lat);
        const res = await accept(pilot, { ...offer, ...change });
        assert.equal(res.statusCode, 403, JSON.stringify(change));
        assert.equal(json(res).code, 'mission_offer_invalid');
      }
      const garbage = await accept(pilot, { ...signedOffer(pilot), signature: Buffer.alloc(64, 7).toString('base64') });
      assert.equal(json(garbage).code, 'mission_offer_invalid');
      assert.equal(await activeMission(pilot), null);
      assert.equal(await aboard(pilot), 0);
    });

    test("another pilot's genuine offer is refused with mission_offer_invalid", async () => {
      const pilot = await newPilot('Taker');
      const other = await newPilot('Owner');
      const offer = signedOffer(other);
      const res = await accept(pilot, offer, receiptAtOrigin(pilot, offer));
      assert.equal(res.statusCode, 403);
      assert.equal(json(res).code, 'mission_offer_invalid');
      // Relabelling it breaks the signature instead.
      const relabelled = await accept(pilot, { ...offer, pilot_id: pilot.id }, receiptAtOrigin(pilot, offer));
      assert.equal(json(relabelled).code, 'mission_offer_invalid');
      assert.equal(await activeMission(pilot), null);
    });

    test('an offer signed by the login key is refused; only the claim key signs offers', async () => {
      const pilot = await newPilot();
      const res = await accept(pilot, signedOffer(pilot, {}, loginKey));
      assert.equal(res.statusCode, 403);
      assert.equal(json(res).code, 'mission_offer_invalid');
    });

    test('an expired offer is refused with 410 mission_offer_expired', async () => {
      const pilot = await newPilot();
      const stale = signedOffer(pilot, { offered_at_ms: Date.now() - 31 * 60_000 });
      const res = await accept(pilot, stale);
      assert.equal(res.statusCode, 410);
      assert.equal(json(res).code, 'mission_offer_expired');
      assert.equal(await activeMission(pilot), null);
    });

    test('an offer from up to 5 s in the future is accepted, no earlier than it was made; beyond that it is refused', async () => {
      const pilot = await newPilot();
      const tooFar = signedOffer(pilot, { offered_at_ms: Date.now() + 10_000 });
      const refused = await accept(pilot, tooFar);
      assert.equal(refused.statusCode, 410);
      assert.equal(json(refused).code, 'mission_offer_expired');

      const ahead = signedOffer(pilot, { offered_at_ms: Date.now() + 3_000 });
      const active = await acceptOk(pilot, ahead);
      // The engine refuses a claim for a mission accepted before its offer was made.
      assert.equal(active.accepted_at_ms, ahead.offered_at_ms);
    });

    test('a missing receipt is refused with docked_receipt_required', async () => {
      const pilot = await newPilot();
      const res = await accept(pilot, signedOffer(pilot), null);
      assert.equal(res.statusCode, 403);
      assert.equal(json(res).code, 'docked_receipt_required');
    });

    test('a receipt at a different dock is refused with not_docked_at_origin', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot);
      const elsewhere = await accept(pilot, offer, receiptAtOrigin(pilot, offer, { dockedEntityId: randomUUID() }));
      assert.equal(elsewhere.statusCode, 403);
      assert.equal(json(elsewhere).code, 'not_docked_at_origin');
      // The same dock id named in another system is another dock.
      const otherSystem = await accept(pilot, offer, receiptAtOrigin(pilot, offer, { systemH3: '8828308285fffff' }));
      assert.equal(json(otherSystem).code, 'not_docked_at_origin');
      assert.equal(await activeMission(pilot), null);
      // Docked at the origin, the same offer goes through.
      await acceptOk(pilot, offer);
    });

    test('a stale receipt is refused with docked_receipt_expired', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot);
      const issuedAtMs = Date.now() - DOCKED_RECEIPT_TTL_MS - 1_000;
      const res = await accept(pilot, offer, receiptAtOrigin(pilot, offer, { issuedAtMs, dockedAtMs: issuedAtMs - 1_000 }));
      assert.equal(res.statusCode, 403);
      assert.equal(json(res).code, 'docked_receipt_expired');
      assert.equal(await activeMission(pilot), null);
    });

    test("a receipt for another pilot, or a tampered one, is refused with docked_receipt_invalid", async () => {
      const pilot = await newPilot();
      const other = await newPilot('Other');
      const offer = signedOffer(pilot);
      const theirs = await accept(pilot, offer, receiptAtOrigin(other, offer));
      assert.equal(theirs.statusCode, 403);
      assert.equal(json(theirs).code, 'docked_receipt_invalid');
      const tampered = { ...receiptAtOrigin(pilot, offer, { dockedEntityId: randomUUID() }), dockedEntityId: offer.origin_station_id };
      assert.equal(json(await accept(pilot, offer, tampered)).code, 'docked_receipt_invalid');
    });

    test('the offer is judged before the receipt, and its signature before its expiry', async () => {
      const pilot = await newPilot();
      const forgedAndStale = { ...signedOffer(pilot, { offered_at_ms: Date.now() - 31 * 60_000 }), reward_credits: 9 };
      assert.equal(json(await accept(pilot, forgedAndStale, null)).code, 'mission_offer_invalid');
      const stale = signedOffer(pilot, { offered_at_ms: Date.now() - 31 * 60_000 });
      assert.equal(json(await accept(pilot, stale, dockedReceipt(pilot))).code, 'mission_offer_expired');
    });

    test('too few free berths is refused with insufficient_berths; passengers already aboard count', async () => {
      const pilot = await newPilot();
      // Tier 1 life support has 3 berths.
      const big = await accept(pilot, signedOffer(pilot, { required_berths: 4 }));
      assert.equal(big.statusCode, 400);
      assert.equal(json(big).code, 'insufficient_berths');
      assert.equal(json(big).available_berths, 3);

      await call(pilot, 'GET', '/ship/loadout'); // creates the ship row
      await setAboard(pilot, 2);
      const full = await accept(pilot, signedOffer(pilot, { required_berths: 2 }));
      assert.equal(full.statusCode, 400);
      assert.equal(json(full).code, 'insufficient_berths');
      assert.equal(json(full).available_berths, 1);
      assert.equal(await activeMission(pilot), null);
      assert.equal(await aboard(pilot), 2);

      // One free berth still takes a one-passenger passage, and boards on top of who is aboard.
      const res = await accept(pilot, signedOffer(pilot, { required_berths: 1 }));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(tokenAboard(res), 3);
      assert.equal(await aboard(pilot), 3);
    });

    test('the origin is on cooldown after a completion there; other docks are not', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot);
      const active = await acceptOk(pilot, offer);
      assert.equal((await complete(pilot, signedClaim(pilot, active))).statusCode, 200);

      const again = await accept(pilot, signedOffer(pilot, { origin_station_id: offer.origin_station_id }));
      assert.equal(again.statusCode, 409);
      assert.equal(json(again).code, 'origin_on_cooldown');
      assert.ok(json(again).remaining_ms > 4 * 60_000 && json(again).remaining_ms <= 5 * 60_000);

      await acceptOk(pilot, signedOffer(pilot));
    });

    test('a mission already completed cannot be accepted again, even offered at another dock', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot);
      assert.equal((await complete(pilot, signedClaim(pilot, active))).statusCode, 200);

      const res = await accept(pilot, signedOffer(pilot, { mission_id: active.mission_id }));
      assert.equal(res.statusCode, 409);
      assert.equal(json(res).code, 'mission_already_completed');
      assert.equal(await activeMission(pilot), null);
    });

    test('malformed offers are schema errors', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot);
      for (const bad of [
        { ...offer, type: 'MISSION_TYPE_UNSPECIFIED' },
        { ...offer, mission_id: 'm1:legacy' },
        { ...offer, origin_station_id: 'station-alpha' },
        { ...offer, signature: 'AAAA' },
        (({ signature, ...rest }) => rest)(offer),
        (({ pilot_id, ...rest }) => rest)(offer)
      ]) {
        assert.equal((await accept(pilot, bad, receiptAtOrigin(pilot, offer))).statusCode, 400);
      }
      assert.equal((await call(pilot, 'POST', '/game/missions/accept', {})).statusCode, 400);
    });

    test('without a claim key the route refuses with 503 CLAIM_KEY_NOT_CONFIGURED', async () => {
      const pilot = await newPilot();
      const configured = app.claimKey;
      app.claimKey = null;
      try {
        const res = await accept(pilot);
        assert.equal(res.statusCode, 503);
        assert.equal(json(res).error, 'CLAIM_KEY_NOT_CONFIGURED');
      } finally {
        app.claimKey = configured;
      }
      assert.equal(await activeMission(pilot), null);
    });

    test('concurrent accepts take one mission and board once', async () => {
      const pilot = await newPilot();
      const offers = [1, 2, 3].map(() => signedOffer(pilot, { required_berths: 1 }));
      const results = await Promise.all(offers.map((offer) => accept(pilot, offer)));
      assert.equal(results.filter((r) => r.statusCode === 200).length, 1);
      assert.equal(await aboard(pilot), 1);
    });
  });

  describe('limits per mission type', () => {
    test('research: three are held at once and a fourth is refused with mission_limit_reached', async () => {
      const pilot = await newPilot();
      const held = [];
      for (let i = 0; i < 3; i++) held.push(await acceptOk(pilot, research(pilot)));

      const fourth = await accept(pilot, research(pilot));
      assert.equal(fourth.statusCode, 409);
      assert.deepEqual(
        (({ error, ...rest }) => rest)(json(fourth)),
        { code: 'mission_limit_reached', type: 'MISSION_TYPE_RESEARCH', limit: 3 }
      );
      // Listed oldest first; `active` is the oldest.
      const res = json(await call(pilot, 'GET', '/game/missions/active'));
      assert.deepEqual(res.missions, held);
      assert.deepEqual(res.active, held[0]);
      assert.deepEqual(res.limits, LIMITS);

      // Abandoning one frees its place.
      assert.equal((await abandon(pilot, held[1].mission_id)).statusCode, 200);
      await acceptOk(pilot, research(pilot));
    });

    test('passage: a second is refused with mission_limit_reached even when it boards no one', async () => {
      const pilot = await newPilot();
      await acceptOk(pilot, signedOffer(pilot, { required_berths: 1 }));
      const second = await accept(pilot, signedOffer(pilot, { required_berths: 0 }));
      assert.equal(second.statusCode, 409);
      assert.equal(json(second).code, 'mission_limit_reached');
      assert.equal(json(second).type, 'MISSION_TYPE_PASSAGE');
      assert.equal(json(second).limit, 1);
      assert.equal(await aboard(pilot), 1);
      assert.equal((await activeIds(pilot)).length, 1);
    });

    test('the types are independent: a passage and three research are held together', async () => {
      const pilot = await newPilot();
      const passage = await acceptOk(pilot, signedOffer(pilot));
      const surveys = [];
      for (let i = 0; i < 3; i++) surveys.push(await acceptOk(pilot, research(pilot)));
      assert.deepEqual(await activeIds(pilot), [passage, ...surveys].map((m) => m.mission_id));
      assert.equal(await aboard(pilot), 2);
      assert.equal(json(await accept(pilot, research(pilot))).code, 'mission_limit_reached');
      assert.equal(json(await accept(pilot, signedOffer(pilot, { required_berths: 0 }))).code, 'mission_limit_reached');
    });

    test('gather: one is held at once, independent of the other types', () => {
      const gather = { type: 'MISSION_TYPE_GATHER' };
      const others = [{ type: 'MISSION_TYPE_PASSAGE' }, { type: 'MISSION_TYPE_RESEARCH' }, { type: 'MISSION_TYPE_RESEARCH' }];
      assert.equal(underMissionLimit(others, 'MISSION_TYPE_GATHER'), true);
      assert.equal(underMissionLimit([...others, gather], 'MISSION_TYPE_GATHER'), false);
      assert.equal(underMissionLimit([gather], 'MISSION_TYPE_RESEARCH'), true);
      assert.equal(underMissionLimit([gather], 'MISSION_TYPE_PASSAGE'), true);
      // A type the table does not list is never taken.
      assert.equal(underMissionLimit([], 'MISSION_TYPE_UNSPECIFIED'), false);
    });

    test('the same mission cannot be held twice', async () => {
      const pilot = await newPilot();
      const offer = research(pilot);
      await acceptOk(pilot, offer);
      const again = await accept(pilot, research(pilot, { mission_id: offer.mission_id }));
      assert.equal(again.statusCode, 409);
      assert.equal(json(again).code, 'mission_already_active');
      assert.equal((await activeIds(pilot)).length, 1);
    });

    test('concurrent accepts of one type stop at its cap', async () => {
      const pilot = await newPilot();
      await acceptOk(pilot, research(pilot));
      await acceptOk(pilot, research(pilot));
      const results = await Promise.all([1, 2, 3].map(() => accept(pilot, research(pilot))));
      assert.equal(results.filter((r) => r.statusCode === 200).length, 1, results.map((r) => r.body).join('\n'));
      assert.deepEqual(results.filter((r) => r.statusCode !== 200).map((r) => json(r).code), ['mission_limit_reached', 'mission_limit_reached']);
      assert.equal((await activeIds(pilot)).length, 3);
    });
  });

  describe('charting', () => {
    // As the engine builds one: no berths, and a round trip back to the dock that offered it.
    const charting = (pilot) => {
      const origin = randomUUID();
      return signedOffer(pilot, {
        type: 'MISSION_TYPE_CHARTING',
        title: 'Cartography Expedition: SYS-3082A9 II',
        origin_station_id: origin,
        destination_station_id: origin,
        required_berths: 0,
        reward_credits: 3000
      });
    };

    test('the offer verifies, and its signed type cannot be changed', () => {
      const offer = charting('pilot-1');
      assert.equal(verifyMissionOffer(offer, app.claimKey.key), true);
      assert.equal(verifyMissionOffer({ ...offer, type: 'MISSION_TYPE_RESEARCH' }, app.claimKey.key), false);
    });

    test('is accepted, boards no one, and only one is held at a time', async () => {
      const pilot = await newPilot();
      const offer = charting(pilot);
      const active = await acceptOk(pilot, offer);
      assert.deepEqual(active.offer, offer);
      assert.equal(await aboard(pilot), 0);

      const second = await accept(pilot, charting(pilot));
      assert.equal(second.statusCode, 409);
      assert.deepEqual(
        (({ error, ...rest }) => rest)(json(second)),
        { code: 'mission_limit_reached', type: 'MISSION_TYPE_CHARTING', limit: 1 }
      );
      // The other types' limits are their own.
      await acceptOk(pilot, research(pilot));
    });

    test('abandoning costs 8 reputation and cools the origin down for 15 minutes', async () => {
      const pilot = await newPilot();
      const offer = charting(pilot);
      await acceptOk(pilot, offer);

      const res = await abandon(pilot, offer.mission_id);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).outcome, 'MISSION_ABANDON_OUTCOME_CANCELLED');
      assert.equal(json(res).reputation_change, -8);
      assert.deepEqual(json(res).standings, { independent: -8 });
      assert.equal(await activeMission(pilot), null);
      assert.deepEqual((await abandonRows(pilot)).map((row) => [row.missionType, row.reputationLoss]), [['CHARTING', -8]]);
      const { remaining_ms } = await cooldown(pilot, offer.origin_station_id);
      assert.ok(remaining_ms > 14 * 60_000 && remaining_ms <= 15 * 60_000, String(remaining_ms));
    });

    test('settles with the pay, 120 + 50 per hex Captain XP, and uses the Science officer', async () => {
      const pilot = await newPilot();
      // Q08 moves no morale numbers.
      const science = await addCrew(pilot, { crewClass: 'SCIENCE', quirkId: 'Q08' });
      const offer = charting(pilot);
      const active = await acceptOk(pilot, offer);
      // Set after the accept, which consumes shore leave: idle, and past its grace, if not used.
      await app.prisma.crewMember.update({ where: { id: science.id }, data: { morale: 70, unutilizedStreak: 2 } });

      // Paid at the offer, so no speed bonus.
      const res = await complete(pilot, signedClaim(pilot, active, { rewardCredits: offer.reward_credits }));
      assert.equal(res.statusCode, 200, res.body);
      const body = json(res);
      assert.equal(body.payout, 3000);
      assert.equal(body.reputation_change, 5);
      assert.equal(body.xpGained, 220); // 120 + 50 x 2
      assert.equal(body.crew_morale[0].utilized, true);
      const member = await app.prisma.crewMember.findUnique({ where: { id: science.id } });
      assert.deepEqual([member.morale, member.unutilizedStreak, member.seniorityXp], [74, 0, 220]);
      assert.equal(await activeMission(pilot), null);
    });
  });

  describe('convoy escort', () => {
    // As the engine builds one: no berths, a civilian V1 offer to a dock 1 to 3 systems away.
    const escort = (pilot, overrides = {}) => signedOffer(pilot, {
      type: 'MISSION_TYPE_CONVOY_ESCORT',
      title: 'Convoy escort to SYS-3082A9 I Station',
      required_berths: 0,
      duration_limit_ms: 7_200_000,
      reward_credits: 3000,
      ...overrides
    });
    const paid = (rewardCredits) => ({ rewardCredits });

    test('the offer verifies under type number 5, and its signed type cannot be changed', () => {
      const offer = escort('pilot-1');
      assert.equal(verifyMissionOffer(offer, app.claimKey.key), true);
      // u32le(type) follows lp(mission_id): 22 domain + lp("pilot-1") + u64 + lp(36-byte id).
      assert.equal(canonicalMissionOfferPayload(offer).readUInt32LE(22 + 11 + 8 + 40), 5);
      assert.equal(verifyMissionOffer({ ...offer, type: 'MISSION_TYPE_CHARTING' }, app.claimKey.key), false);
    });

    test('is accepted by an armed ship, boards no one, and only one is held at a time', async () => {
      const pilot = await armedPilot();
      const offer = escort(pilot);
      const active = await acceptOk(pilot, offer);
      assert.deepEqual(active.offer, offer);
      assert.equal(await aboard(pilot), 0);

      const second = await accept(pilot, escort(pilot));
      assert.equal(second.statusCode, 409);
      assert.deepEqual(
        (({ error, ...rest }) => rest)(json(second)),
        { code: 'mission_limit_reached', type: 'MISSION_TYPE_CONVOY_ESCORT', limit: 1 }
      );
      // The other types' limits are their own.
      await acceptOk(pilot, research(pilot));
    });

    test('abandoning costs 8 reputation and cools the origin down for 15 minutes', async () => {
      const pilot = await armedPilot();
      const offer = escort(pilot);
      await acceptOk(pilot, offer);

      const res = await abandon(pilot, offer.mission_id);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).outcome, 'MISSION_ABANDON_OUTCOME_CANCELLED');
      assert.equal(json(res).reputation_change, -8);
      assert.deepEqual((await abandonRows(pilot)).map((row) => [row.missionType, row.reputationLoss]), [['CONVOY_ESCORT', -8]]);
      const { remaining_ms } = await cooldown(pilot, offer.origin_station_id);
      assert.ok(remaining_ms > 14 * 60_000 && remaining_ms <= 15 * 60_000, String(remaining_ms));
    });

    test('pays the offered reward with 150 + 60 per hex Captain XP', async () => {
      const pilot = await armedPilot();
      const offer = escort(pilot);
      const active = await acceptOk(pilot, offer);

      const res = await complete(pilot, signedClaim(pilot, active, paid(offer.reward_credits)));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).payout, 3000);
      assert.equal(json(res).xpGained, 270); // 150 + 60 x 2
      assert.equal(await activeMission(pilot), null);
    });

    test('pays an ambush bonus the engine signed, up to 1.25 x the offer, and refuses more', async () => {
      const pilot = await armedPilot();
      const offer = escort(pilot);
      const active = await acceptOk(pilot, offer);

      // 1.25 x 3000 = 3750 is the most: one credit more is refused and the mission is still held.
      const over = await complete(pilot, signedClaim(pilot, active, paid(3751)));
      assert.equal(over.statusCode, 400, over.body);
      assert.equal(json(over).error, 'Claim reward exceeds the most this mission can pay.');
      assert.equal((await activeIds(pilot)).length, 1);

      const res = await complete(pilot, signedClaim(pilot, active, paid(3750)));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).payout, 3750);
      // The bonus pays credits only: no speed-bonus XP (the fight earned its own when it settled).
      assert.equal(json(res).xpGained, 270);
      assert.equal(await activeMission(pilot), null);
    });

    test('a Perfectionist does not count an escort ambush bonus as a missed or earned speed bonus', async () => {
      const pilot = await armedPilot();
      const perfectionist = await addCrew(pilot, { crewClass: 'PILOT', quirkId: 'Q15' });
      const offer = escort(pilot);
      const active = await acceptOk(pilot, offer);
      await app.prisma.crewMember.update({ where: { id: perfectionist.id }, data: { morale: 70 } });
      const res = await complete(pilot, signedClaim(pilot, active, paid(3750)));
      assert.equal(res.statusCode, 200, res.body);
      // As for an escort paid at its offer (see the next test): the utilized Pilot's usual gain, nothing else.
      assert.equal((await app.prisma.crewMember.findUnique({ where: { id: perfectionist.id } })).morale, 74);
    });

    test('a survivor passage still pays at most its offer', () => {
      assert.equal(maxRewardCredits({ type: 'MISSION_TYPE_RESCUE_PASSAGE', reward_credits: 3000 }), 3000);
      assert.equal(maxRewardCredits({ type: 'MISSION_TYPE_CONVOY_ESCORT', reward_credits: 3000 }), 3750);
      assert.equal(maxRewardCredits({ type: 'MISSION_TYPE_PASSAGE', reward_credits: 3000 }), 3750);
    });

    test('a Perfectionist minds a late escort only', async () => {
      for (const [reward, morale] of [[3000, 74], [2000, 66]]) {
        const pilot = await armedPilot();
        // Q15 is the Perfectionist; a Pilot is utilized by any mission of a hex or more.
        const perfectionist = await addCrew(pilot, { crewClass: 'PILOT', quirkId: 'Q15' });
        const offer = escort(pilot);
        const active = await acceptOk(pilot, offer);
        await app.prisma.crewMember.update({ where: { id: perfectionist.id }, data: { morale: 70 } });
        const res = await complete(pilot, signedClaim(pilot, active, paid(reward)));
        assert.equal(res.statusCode, 200, res.body);
        assert.equal((await app.prisma.crewMember.findUnique({ where: { id: perfectionist.id } })).morale, morale, String(reward));
      }
    });

    const ARMED_SHIP_REQUIRED = { error: 'Escort missions need an armed ship.', code: 'armed_ship_required' };
    const weaponDps = async (pilot) => json(await call(pilot, 'GET', '/ship/loadout')).ship_attributes.weapon_dps;
    const refusedUnarmed = async (pilot) => {
      const offer = escort(pilot);
      const res = await accept(pilot, offer);
      assert.equal(res.statusCode, 403, res.body);
      assert.deepEqual(json(res), ARMED_SHIP_REQUIRED);
      // The refusal changes nothing: no mission is held and the origin is not cooled down.
      assert.deepEqual(await activeIds(pilot), []);
      assert.equal((await cooldown(pilot, offer.origin_station_id)).active, false);
      return offer;
    };

    test('is refused to a ship with no weapons fitted, with armed_ship_required', async () => {
      const pilot = await newPilot();
      assert.equal(await weaponDps(pilot), 0);
      await refusedUnarmed(pilot);
    });

    test('is refused when the weapons are destroyed, whatever their tier or the Gunner aboard', async () => {
      const pilot = await newPilot();
      await fitWeapons(pilot, { tier: 3, healthPct: 0 });
      await addCrew(pilot, { crewClass: 'GUNNER' });
      assert.equal(await weaponDps(pilot), 0);
      await refusedUnarmed(pilot);
    });

    test('reads the ship at accept time: weapons destroyed after arming refuse it, damaged working ones take it', async () => {
      const pilot = await armedPilot();
      await fitWeapons(pilot, { tier: 1, healthPct: 0 });
      const offer = await refusedUnarmed(pilot);
      await fitWeapons(pilot, { tier: 1, healthPct: 10 });
      assert.ok(await weaponDps(pilot) > 0);
      await acceptOk(pilot, offer);
    });

    test('the other types need no weapons: an unarmed ship accepts a passage, research and charting', async () => {
      const pilot = await newPilot();
      await acceptOk(pilot, signedOffer(pilot));
      await acceptOk(pilot, research(pilot));
      await acceptOk(pilot, signedOffer(pilot, { type: 'MISSION_TYPE_CHARTING', required_berths: 0 }));
      assert.equal((await activeIds(pilot)).length, 3);
    });
  });

  describe('bounty', () => {
    const MIN = 60_000;
    // As the engine builds one: no berths, a civilian V1 offer handed in back at the origin, the fugitive 1 to 4 systems out.
    const bounty = (pilot, overrides = {}) => {
      const origin = randomUUID();
      return signedOffer(pilot, {
        type: 'MISSION_TYPE_BOUNTY',
        title: 'Bounty on a fugitive',
        origin_station_id: origin,
        destination_station_id: origin,
        distance_hexes: 3,
        required_berths: 0,
        duration_limit_ms: 600_000,
        reward_credits: 3000,
        ...overrides
      });
    };
    const paid = (rewardCredits) => ({ rewardCredits });

    test('the offer verifies under type number 6, and its signed type cannot be changed', () => {
      const offer = bounty('pilot-1');
      assert.equal(verifyMissionOffer(offer, app.claimKey.key), true);
      // u32le(type) follows lp(mission_id): 22 domain + lp("pilot-1") + u64 + lp(36-byte id).
      assert.equal(canonicalMissionOfferPayload(offer).readUInt32LE(22 + 11 + 8 + 40), 6);
      assert.equal(verifyMissionOffer({ ...offer, type: 'MISSION_TYPE_CONVOY_ESCORT' }, app.claimKey.key), false);
    });

    test('is refused to a ship without a working weapon, with armed_ship_required', async () => {
      const unarmed = await newPilot();
      const destroyed = await newPilot();
      await fitWeapons(destroyed, { tier: 3, healthPct: 0 });
      for (const pilot of [unarmed, destroyed]) {
        const offer = bounty(pilot);
        const res = await accept(pilot, offer);
        assert.equal(res.statusCode, 403, res.body);
        assert.deepEqual(json(res), { error: 'Bounty missions need an armed ship.', code: 'armed_ship_required' });
        assert.deepEqual(await activeIds(pilot), []);
        assert.equal((await cooldown(pilot, offer.origin_station_id)).active, false);
      }
    });

    test('is accepted by an armed ship, listed, boards no one, and only one is held at a time', async () => {
      const pilot = await armedPilot();
      const offer = bounty(pilot);
      const active = await acceptOk(pilot, offer);
      assert.deepEqual(active.offer, offer);
      assert.deepEqual(await activeMission(pilot), active);
      assert.equal(await aboard(pilot), 0);

      const second = await accept(pilot, bounty(pilot));
      assert.equal(second.statusCode, 409);
      assert.deepEqual(
        (({ error, ...rest }) => rest)(json(second)),
        { code: 'mission_limit_reached', type: 'MISSION_TYPE_BOUNTY', limit: 1 }
      );
      // A convoy escort has its own limit.
      await acceptOk(pilot, signedOffer(pilot, { type: 'MISSION_TYPE_CONVOY_ESCORT', required_berths: 0 }));
    });

    test('pays the offered reward once, with 150 + 60 per hex Captain XP, and refuses a claim above it', async () => {
      const pilot = await armedPilot();
      const offer = bounty(pilot);
      const active = await acceptOk(pilot, offer);

      const over = await complete(pilot, signedClaim(pilot, active, paid(3001)));
      assert.equal(over.statusCode, 400, over.body);
      assert.equal(json(over).error, 'Claim reward exceeds the most this mission can pay.');
      assert.equal((await activeIds(pilot)).length, 1);
      assert.equal(await credits(pilot), 0);

      const claim = signedClaim(pilot, active, paid(3000));
      const res = await complete(pilot, claim);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).payout, 3000);
      assert.equal(json(res).xpGained, 330); // 150 + 60 x 3
      assert.equal(await activeMission(pilot), null);
      assert.equal((await complete(pilot, claim)).statusCode, 404);
      assert.equal(await credits(pilot), 3000);
    });

    test('a late claim pays the signed decayed reward', async () => {
      const pilot = await armedPilot();
      const late = await acceptedAgo(pilot, await acceptOk(pilot, bounty(pilot)), 25 * MIN);
      const res = await complete(pilot, signedClaim(pilot, late, {
        completedAtMs: late.deadline_ms + 15 * MIN, rewardCredits: 1200, reputationChange: -2
      }));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).payout, 1200);
      assert.equal(json(res).reputation_change, -2);
      assert.equal(await credits(pilot), 1200);
    });

    test('abandoning costs 8 reputation and cools the origin down for 15 minutes', async () => {
      const pilot = await armedPilot();
      const offer = bounty(pilot);
      await acceptOk(pilot, offer);

      const res = await abandon(pilot, offer.mission_id);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).outcome, CANCELLED);
      assert.equal(json(res).reputation_change, -8);
      assert.deepEqual((await abandonRows(pilot)).map((row) => [row.missionType, row.reputationLoss]), [['BOUNTY', -8]]);
      const { remaining_ms } = await cooldown(pilot, offer.origin_station_id);
      assert.ok(remaining_ms > 14 * MIN && remaining_ms <= 15 * MIN, String(remaining_ms));
    });

    test('a cancel at the origin soon after accepting is free', async () => {
      const pilot = await armedPilot();
      const offer = bounty(pilot);
      await acceptOk(pilot, offer);

      const res = await abandonAtOrigin(pilot, offer);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).reputation_change, 0);
      assert.equal((await cooldown(pilot, offer.origin_station_id)).active, false);
      assert.deepEqual((await abandonRows(pilot)).map((row) => row.reason), ['free_cancel']);
    });

    test('a completed bounty and a completed convoy escort each use the Gunner', async () => {
      for (const type of ['MISSION_TYPE_BOUNTY', 'MISSION_TYPE_CONVOY_ESCORT']) {
        const pilot = await armedPilot();
        // Q08 is the quirk with no morale, class or wage terms.
        const gunner = await addCrew(pilot, { crewClass: 'GUNNER', quirkId: 'Q08' });
        const offer = bounty(pilot, { type });
        const active = await acceptOk(pilot, offer);
        await app.prisma.crewMember.update({ where: { id: gunner.id }, data: { morale: 70, unutilizedStreak: 2 } });

        const res = await complete(pilot, signedClaim(pilot, active, paid(3000)));
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(json(res).crew_morale[0].utilized, true, type);
        const member = await app.prisma.crewMember.findUnique({ where: { id: gunner.id } });
        assert.deepEqual([member.morale, member.unutilizedStreak], [74, 0], type);
      }
    });
  });

  describe('survivor passage', () => {
    // As the engine signs one when a rescued merchant can't be saved: offered at the wreck (its entity id is the
    // origin), to the nearest safe dock 0 or 1 hex away, with an accept window of 120 s. Pay 400 + 250 per
    // survivor + 500 per hex; +2 standing with the merchant's faction.
    const survivors = (pilot, overrides = {}) => {
      const offeredAtMs = overrides.offered_at_ms ?? Date.now();
      return signedOffer(pilot, {
        type: 'MISSION_TYPE_RESCUE_PASSAGE',
        title: 'Survivors to SYS-3082A9 I Station',
        description: 'Three survivors of a wrecked merchant need a ride to SYS-3082A9 I Station.',
        distance_hexes: 1,
        required_berths: 3,
        duration_limit_ms: 900_000,
        reward_credits: 1650,
        reputation_change: 2,
        faction_id: 'alpha',
        offered_at_ms: offeredAtMs,
        expires_at_ms: offeredAtMs + 120_000,
        ...overrides
      });
    };
    const acceptInFlight = (pilot, offer) => accept(pilot, offer, null);
    async function acceptInFlightOk(pilot, offer) {
      const res = await acceptInFlight(pilot, offer);
      assert.equal(res.statusCode, 200, res.body);
      return json(res);
    }

    test('the offer verifies under type number 7, and its signed type cannot be changed', () => {
      const offer = survivors('pilot-1');
      assert.equal(verifyMissionOffer(offer, app.claimKey.key), true);
      // u32le(type) follows lp(mission_id): 22 domain + lp("pilot-1") + u64 + lp(36-byte id).
      assert.equal(canonicalMissionOfferPayload(offer).readUInt32LE(22 + 11 + 8 + 40), 7);
      assert.equal(verifyMissionOffer({ ...offer, type: 'MISSION_TYPE_PASSAGE' }, app.claimKey.key), false);
    });

    test('is accepted in flight with no docked receipt, and boards the survivors', async () => {
      const pilot = await newPilot();
      const offer = survivors(pilot);
      const body = await acceptInFlightOk(pilot, offer);
      assert.deepEqual(body.active.offer, offer);
      assert.equal(body.docking, undefined);
      assert.equal(app.jwt.verify(body.token).ship_attributes.passengers_aboard, 3);
      assert.equal(await aboard(pilot), 3);
      assert.deepEqual(await activeIds(pilot), [offer.mission_id]);
    });

    test('a receipt sent along is not read: the wreck is no dock', async () => {
      const pilot = await newPilot();
      const offer = survivors(pilot, { required_berths: 1 });
      // Signed by the wrong key, which would refuse any other type's accept.
      const res = await accept(pilot, offer, dockedReceipt(pilot, {}, loginKey));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(await aboard(pilot), 1);
    });

    test('is refused once the 120 s accept window has passed, whatever expiry it carries', async () => {
      const pilot = await newPilot();
      const late = survivors(pilot, { offered_at_ms: Date.now() - 121_000, expires_at_ms: Date.now() + 60_000 });
      const res = await acceptInFlight(pilot, late);
      assert.equal(res.statusCode, 410, res.body);
      assert.equal(json(res).code, 'mission_offer_expired');

      const expired = survivors(pilot, { offered_at_ms: Date.now() - 100_000, expires_at_ms: Date.now() - 1 });
      assert.equal(json(await acceptInFlight(pilot, expired)).code, 'mission_offer_expired');

      // Still inside the window.
      await acceptInFlightOk(pilot, survivors(pilot, { offered_at_ms: Date.now() - 100_000 }));
    });

    test('other types still need a docked receipt at their origin', async () => {
      const pilot = await newPilot();
      const res = await accept(pilot, signedOffer(pilot), null);
      assert.equal(res.statusCode, 403);
      assert.equal(json(res).code, 'docked_receipt_required');
    });

    test('too few free berths is refused with insufficient_berths; passengers already aboard count', async () => {
      const pilot = await newPilot();
      // Tier 1 life support has 3 berths.
      const big = await acceptInFlight(pilot, survivors(pilot, { required_berths: 4 }));
      assert.equal(big.statusCode, 400);
      assert.deepEqual([json(big).code, json(big).available_berths], ['insufficient_berths', 3]);

      await call(pilot, 'GET', '/ship/loadout'); // creates the ship row
      await setAboard(pilot, 2);
      const full = await acceptInFlight(pilot, survivors(pilot, { required_berths: 2 }));
      assert.equal(full.statusCode, 400);
      assert.deepEqual([json(full).code, json(full).available_berths], ['insufficient_berths', 1]);
      assert.deepEqual(await activeIds(pilot), []);
      assert.equal(await aboard(pilot), 2);
    });

    test('only one is held at a time, beside the other types', async () => {
      const pilot = await newPilot();
      await acceptInFlightOk(pilot, survivors(pilot, { required_berths: 1 }));

      const second = await acceptInFlight(pilot, survivors(pilot, { required_berths: 1 }));
      assert.equal(second.statusCode, 409);
      assert.deepEqual(
        (({ error, ...rest }) => rest)(json(second)),
        { code: 'mission_limit_reached', type: 'MISSION_TYPE_RESCUE_PASSAGE', limit: 1 }
      );
      // A board passage is a type of its own: its two passengers take the other free berths.
      await acceptOk(pilot, signedOffer(pilot));
      assert.equal(await aboard(pilot), 3);
    });

    test('pays at most the offered reward, as there is no speed bonus, with XP 60 + 40/hex + 10/survivor and +2 standing', async () => {
      const pilot = await newPilot();
      const offer = survivors(pilot);
      const { active } = await acceptInFlightOk(pilot, offer);

      const over = await complete(pilot, signedClaim(pilot, active, { rewardCredits: offer.reward_credits + 1 }));
      assert.equal(over.statusCode, 400, over.body);
      assert.deepEqual(await activeIds(pilot), [offer.mission_id]);

      const res = await complete(pilot, signedClaim(pilot, active, { rewardCredits: offer.reward_credits }));
      assert.equal(res.statusCode, 200, res.body);
      const body = json(res);
      assert.equal(body.payout, 1650);
      assert.equal(body.xpGained, 130); // 60 + 40 x 1 + 10 x 3
      assert.equal(body.reputation_change, 2);
      assert.deepEqual(body.standings, { alpha: 2 });
      // The survivors step off at the destination.
      assert.equal(tokenAboard(res), 0);
      assert.equal(await aboard(pilot), 0);
      assert.equal(await activeMission(pilot), null);
      // The wreck has no board to cool down.
      assert.equal((await cooldown(pilot, offer.origin_station_id)).active, false);
      assert.equal(await app.prisma.missionCooldown.count({ where: { playerId: pilot.id } }), 0);
    });

    test('XP grows by 10 a survivor and 40 a hex', async () => {
      for (const [hexes, berths, xp] of [[0, 1, 70], [1, 1, 110], [0, 2, 80]]) {
        const pilot = await newPilot();
        const offer = survivors(pilot, { distance_hexes: hexes, required_berths: berths, reward_credits: 400 + 250 * berths + 500 * hexes });
        const { active } = await acceptInFlightOk(pilot, offer);
        const res = await complete(pilot, signedClaim(pilot, active, { rewardCredits: offer.reward_credits }));
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(json(res).xpGained, xp, `${hexes} hexes, ${berths} survivors`);
      }
    });

    test('abandoning costs nothing: the survivors step off, never as hostages, and no cooldown starts', async () => {
      for (const receipt of [undefined, 'elsewhere']) {
        const pilot = await newPilot();
        const offer = survivors(pilot, { required_berths: 2 });
        await acceptInFlightOk(pilot, offer);
        assert.equal(await aboard(pilot), 2);

        const res = await call(pilot, 'POST', '/game/missions/abandon', {
          missionId: offer.mission_id, ...(receipt && { dockedReceipt: dockedReceipt(pilot) })
        });
        assert.equal(res.statusCode, 200, res.body);
        const body = json(res);
        assert.equal(body.outcome, 'MISSION_ABANDON_OUTCOME_CANCELLED', String(receipt));
        assert.equal(body.reputation_change, 0);
        assert.equal(body.hostage, undefined);
        assert.deepEqual(body.standings, {});
        assert.equal(tokenAboard(res), 0);
        assert.equal(await aboard(pilot), 0);
        const [row] = await abandonRows(pilot);
        assert.deepEqual(
          [row.missionType, row.reputationLoss, row.hostageBerths, row.reason],
          ['RESCUE_PASSAGE', 0, 0, receipt ? 'in_port_dock' : 'in_flight']
        );
        assert.equal(json(await call(pilot, 'GET', '/game/missions/active')).hostages, undefined);
        assert.equal(await app.prisma.missionCooldown.count({ where: { playerId: pilot.id } }), 0);
        assert.equal(await app.prisma.reputationLedger.count({ where: { playerId: pilot.id } }), 0);

        // An abandoned offer stays abandoned.
        assert.equal(json(await acceptInFlight(pilot, offer)).code, 'mission_abandoned');
      }
    });
  });

  describe('cooldown', () => {
    test('reports the per-origin cooldown after a completion', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot);
      assert.deepEqual(await cooldown(pilot, offer.origin_station_id), { active: false, remaining_ms: 0, available_at_ms: 0 });

      const active = await acceptOk(pilot, offer);
      assert.equal((await complete(pilot, signedClaim(pilot, active))).statusCode, 200);
      const after = await cooldown(pilot, offer.origin_station_id);
      assert.equal(after.active, true);
      assert.ok(after.remaining_ms > 4 * 60_000 && after.remaining_ms <= 5 * 60_000);
      assert.ok(Math.abs(after.available_at_ms - (Date.now() + after.remaining_ms)) < 5_000);

      assert.equal((await cooldown(pilot, randomUUID())).active, false);
    });

    test('takes a dock id only', async () => {
      const pilot = await newPilot();
      for (const q of ['', '?originId=station-alpha', '?originId=2FE1F208-C003-44C5-929E-1B020D5A2E47']) {
        assert.equal((await call(pilot, 'GET', `/game/missions/cooldown${q}`)).statusCode, 400, q);
      }
    });
  });

  describe('abandon', () => {
    test('unboards the passengers at the origin, reissues the token and pays nothing', async () => {
      const pilot = await newPilot();
      assert.equal((await call(pilot, 'POST', '/game/missions/abandon')).statusCode, 404);
      const offer = signedOffer(pilot);
      await acceptOk(pilot, offer);
      assert.equal(await aboard(pilot), 2);

      const res = await abandonAtOrigin(pilot, offer);
      assert.equal(res.statusCode, 200);
      assert.equal(json(res).abandoned, true);
      assert.equal(json(res).mission_id, offer.mission_id);
      assert.equal(tokenAboard(res), 0);
      assert.equal(await aboard(pilot), 0);
      assert.equal(await activeMission(pilot), null);
      assert.equal(await credits(pilot), 0);
      assert.equal((await call(pilot, 'POST', '/game/missions/abandon')).statusCode, 404);
    });

    test('unboards only that mission\'s passengers, and never below zero', async () => {
      const pilot = await newPilot();
      await call(pilot, 'GET', '/ship/loadout');
      await setAboard(pilot, 1);
      const first = signedOffer(pilot, { required_berths: 1 });
      await acceptOk(pilot, first);
      assert.equal(await aboard(pilot), 2);
      assert.equal(tokenAboard(await abandonAtOrigin(pilot, first)), 1);

      await setAboard(pilot, 0);
      const second = signedOffer(pilot, { required_berths: 2 });
      await acceptOk(pilot, second);
      await setAboard(pilot, 1);
      assert.equal(tokenAboard(await abandonAtOrigin(pilot, second)), 0);
      assert.equal(await storedAboard(pilot), 0);
    });

    test('by id while others are held; only the passage unboards anyone', async () => {
      const pilot = await newPilot();
      const passageOffer = signedOffer(pilot);
      const passage = await acceptOk(pilot, passageOffer);
      const survey = await acceptOk(pilot, research(pilot));
      const other = await acceptOk(pilot, research(pilot));

      const unnamed = await abandon(pilot);
      assert.equal(unnamed.statusCode, 400);
      assert.equal(json(unnamed).code, 'mission_id_required');
      assert.equal((await abandon(pilot, randomUUID())).statusCode, 404);
      assert.equal((await abandon(pilot, 'not-a-mission-id')).statusCode, 400);
      assert.equal((await activeIds(pilot)).length, 3);

      const res = await abandon(pilot, survey.mission_id);
      assert.equal(res.statusCode, 200);
      assert.equal(json(res).mission_id, survey.mission_id);
      assert.equal(tokenAboard(res), 2);
      assert.deepEqual(await activeIds(pilot), [passage.mission_id, other.mission_id]);

      const off = await call(pilot, 'POST', '/game/missions/abandon', { missionId: passage.mission_id, dockedReceipt: receiptAtOrigin(pilot, passageOffer) });
      assert.equal(json(off).mission_id, passage.mission_id);
      assert.equal(tokenAboard(off), 0);
      assert.equal(await aboard(pilot), 0);

      // With one left, the id may be left out again.
      assert.equal(json(await abandon(pilot)).mission_id, other.mission_id);
      assert.deepEqual(await activeIds(pilot), []);
    });
  });

  describe('missions stored before offers were signed', () => {
    const legacyOffer = (extra = {}) => ({
      mission_id: 'm1:station-alpha:8828308281fffff:497562:0',
      type: 'MISSION_TYPE_PASSAGE',
      origin_station_id: 'station-alpha',
      origin_system_h3: '8828308281fffff',
      destination_station_id: 'station-8828308285fffff',
      destination_lat: 37.77,
      destination_lng: -122.41,
      required_berths: 1,
      duration_limit_ms: 600_000,
      reward_credits: 150,
      reputation_change: 1,
      expires_at_ms: Date.now() + 60_000,
      ...extra
    });
    const seed = (pilot, missionId, offer) =>
      app.prisma.playerMission.create({ data: { playerId: pilot.id, missionId, originStationId: offer.origin_station_id, offer } });
    const rows = (pilot) => app.prisma.playerMission.count({ where: { playerId: pilot.id } });

    test('are removed, reported as cancelled, and leave the pilot free to accept a fresh offer', async () => {
      const pilot = await newPilot();
      const offer = legacyOffer();
      await seed(pilot, offer.mission_id, offer);

      const res = json(await call(pilot, 'GET', '/game/missions/active'));
      assert.equal(res.active, null);
      assert.deepEqual(res.missions, []);
      assert.deepEqual(res.cancelled_missions, [res.cancelled_mission]);
      assert.equal(res.cancelled_mission.mission_id, offer.mission_id);
      assert.equal(res.cancelled_mission.reason, 'format_changed');
      assert.match(res.cancelled_mission.message, /format changed/);
      assert.equal(await rows(pilot), 0);
      assert.equal(await credits(pilot), 0); // nothing was charged at accept, so nothing is refunded

      // Reported once; afterwards there is simply no mission.
      assert.deepEqual(json(await call(pilot, 'GET', '/game/missions/active')), NO_MISSIONS);
      await acceptOk(pilot);
    });

    test('are recognised by a missing signature alone, a missing exact destination alone, or a legacy id alone', async () => {
      // The last format: engine-derived UUID and exact coordinates, but unsigned.
      const unsigned = await newPilot();
      const uuid = '4a5d3a52-6f0c-4b0e-8a64-0c9a3a0f1b11';
      await seed(unsigned, uuid, legacyOffer({ mission_id: uuid, exact_destination: ['37.77', '-122.41'] }));
      assert.equal(json(await call(unsigned, 'GET', '/game/missions/active')).cancelled_mission.mission_id, uuid);

      const signature = Buffer.alloc(64, 7).toString('base64');
      const noExact = await newPilot();
      await seed(noExact, uuid, legacyOffer({ mission_id: uuid, signature }));
      assert.equal(json(await call(noExact, 'GET', '/game/missions/active')).cancelled_mission.mission_id, uuid);

      const legacyId = await newPilot();
      const offer = legacyOffer({ exact_destination: ['37.77', '-122.41'], signature });
      await seed(legacyId, offer.mission_id, offer);
      assert.equal(json(await call(legacyId, 'GET', '/game/missions/active')).cancelled_mission.mission_id, offer.mission_id);
    });

    test('block neither accepting nor abandoning, unboard no one, and cannot be completed', async () => {
      const pilot = await newPilot();
      const offer = legacyOffer();
      await seed(pilot, offer.mission_id, offer);
      // Accepting sweeps the stale row away instead of answering "already active".
      await acceptOk(pilot);
      assert.equal(await rows(pilot), 1);
      assert.equal(await aboard(pilot), 2);

      const other = await newPilot();
      await call(other, 'GET', '/ship/loadout');
      await setAboard(other, 1);
      await seed(other, offer.mission_id, offer);
      assert.equal((await call(other, 'POST', '/game/missions/abandon')).statusCode, 404);
      assert.equal(await rows(other), 0);
      assert.equal(await aboard(other), 1); // the legacy accept never boarded anyone

      const stale = await newPilot();
      await seed(stale, offer.mission_id, offer);
      const claim = signedClaim(stale, { mission_id: offer.mission_id, accepted_at_ms: Date.now() - 60_000, offer: { ...offer, reward_credits: 150 } });
      assert.equal((await complete(stale, claim)).statusCode, 404);
      assert.equal(await credits(stale), 0);
    });

    test('a current mission is left alone', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot);
      assert.deepEqual(json(await call(pilot, 'GET', '/game/missions/active')), heldBody(active));
    });

    test('a refused accept leaves them in place, to be reported', async () => {
      const pilot = await newPilot();
      const offer = legacyOffer();
      await seed(pilot, offer.mission_id, offer);
      assert.equal(json(await accept(pilot, signedOffer(pilot, { required_berths: 4 }))).code, 'insufficient_berths');
      assert.equal(json(await call(pilot, 'GET', '/game/missions/active')).cancelled_mission.mission_id, offer.mission_id);
    });
  });

  describe('completion', () => {
    test('valid signed claim pays out, sets cooldown, unboards, reissues the token, and cannot be replayed', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot);
      const active = await acceptOk(pilot, offer);
      assert.equal(await aboard(pilot), 2);
      const claim = signedClaim(pilot, active);

      const res = await complete(pilot, claim);
      assert.equal(res.statusCode, 200);
      const { token, ...body } = json(res);
      assert.deepEqual(body, {
        success: true,
        credits: claim.rewardCredits,
        payout: claim.rewardCredits,
        grossCredits: claim.rewardCredits,
        crewShareCredits: 0,
        netCredits: claim.rewardCredits,
        crewPayouts: [],
        reputation_change: 5,
        standings: { independent: 5 },
        // The claim earned the speed bonus (paid above the offer): (100 + 40 x 2 + 10 x 2) x 1.25.
        xpGained: 250,
        currentLevel: 2,
        traitPointsAvailable: 1
      });
      assert.equal(app.jwt.verify(token).ship_attributes.passengers_aboard, 0);
      assert.equal(await aboard(pilot), 0);

      assert.equal(await credits(pilot), claim.rewardCredits);
      assert.equal(await activeMission(pilot), null);
      assert.equal((await cooldown(pilot, offer.origin_station_id)).active, true);

      // Replayed claim: no active mission, so no second payout.
      const replay = await complete(pilot, claim);
      assert.equal(replay.statusCode, 404);
      assert.equal(await credits(pilot), claim.rewardCredits);
    });

    test('crew on standby still take their wage share of the payout', async () => {
      const pilot = await newPilot();
      await addCrew(pilot, { crewClass: 'CHEF', rank: 'NOVICE', wageShareBp: 500, status: 'STANDBY', spaceshipId: null });
      const active = await acceptOk(pilot, research(pilot));
      const claim = signedClaim(pilot, active, { rewardCredits: 1000 });
      const res = await complete(pilot, claim);
      assert.equal(res.statusCode, 200, res.body);
      const body = json(res);
      assert.deepEqual([body.grossCredits, body.crewShareCredits, body.netCredits], [1000, 50, 950]);
      assert.equal(body.credits, 950);
    });

    test('ASSERT-2.2.3: the active crew take their wage share of the payout and the pilot is paid the rest', async () => {
      const pilot = await newPilot();
      const chef = await addCrew(pilot, { crewClass: 'CHEF', rank: 'NOVICE', wageShareBp: 500 });
      const doctor = await addCrew(pilot, { crewClass: 'DOCTOR', rank: 'ADEPT', wageShareBp: 800, quirkId: 'Q13' }); // CHARMING: +1.5%
      await app.prisma.shipComponentRecord.updateMany({ where: { spaceship: { playerId: pilot.id }, type: 'HULL' }, data: { tier: 2 } });
      const active = await acceptOk(pilot, research(pilot));
      const claim = signedClaim(pilot, active, { rewardCredits: 1000 });

      const res = await complete(pilot, claim);
      assert.equal(res.statusCode, 200, res.body);
      const body = json(res);
      // 5.0% and 9.5% of 1000, rounded down.
      assert.deepEqual([body.grossCredits, body.crewShareCredits, body.netCredits], [1000, 145, 855]);
      assert.deepEqual(body.crewPayouts.map((p) => [p.crewId, p.shareCredits]), [[chef.id, 50], [doctor.id, 95]]);
      assert.equal(body.payout, 1000);
      assert.equal(body.credits, 855);
      assert.equal(await credits(pilot), 855);
    });

    test('a crew share rounds down, so a tiny payout can leave the pilot everything', async () => {
      const pilot = await newPilot();
      await addCrew(pilot, { crewClass: 'CHEF', rank: 'NOVICE', wageShareBp: 500 });
      const active = await acceptOk(pilot, research(pilot));
      const res = await complete(pilot, signedClaim(pilot, active, { rewardCredits: 19 }));
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual([json(res).crewShareCredits, json(res).netCredits], [0, 19]);
      assert.equal(await credits(pilot), 19);
    });

    test('unboards only the mission\'s passengers, and never below zero', async () => {
      const pilot = await newPilot();
      await call(pilot, 'GET', '/ship/loadout');
      await setAboard(pilot, 1);
      const one = await acceptOk(pilot, signedOffer(pilot, { required_berths: 1 }));
      assert.equal(tokenAboard(await complete(pilot, signedClaim(pilot, one))), 1);

      const two = await acceptOk(pilot, signedOffer(pilot, { required_berths: 1 }));
      await setAboard(pilot, 0);
      assert.equal(tokenAboard(await complete(pilot, signedClaim(pilot, two))), 0);
      assert.equal(await storedAboard(pilot), 0);
    });

    test('invalid signature is rejected and grants nothing', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot);
      const claim = signedClaim(pilot, active);

      const tampered = { ...claim, rewardCredits: claim.rewardCredits + 1 }; // signature no longer covers this
      assert.equal((await complete(pilot, tampered)).statusCode, 403);
      const garbage = { ...claim, signature: Buffer.alloc(64, 7).toString('base64') };
      assert.equal((await complete(pilot, garbage)).statusCode, 403);
      const short = { ...claim, signature: 'AAAA' };
      assert.equal((await complete(pilot, short)).statusCode, 403);

      assert.equal(await credits(pilot), 0);
      assert.ok(await activeMission(pilot));
      assert.equal(await aboard(pilot), 2);
      // The genuine claim still works afterwards.
      assert.equal((await complete(pilot, claim)).statusCode, 200);
    });

    test('a claim signed with the login key is rejected; only the claim key verifies engine claims', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot);

      const forged = signedClaim(pilot, active, {}, loginKey);
      assert.equal((await complete(pilot, forged)).statusCode, 403);
      assert.equal(await credits(pilot), 0);
      assert.ok(await activeMission(pilot));

      assert.equal((await complete(pilot, signedClaim(pilot, active))).statusCode, 200);
    });

    test('refuses with a stable error when no claim key is configured', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot);
      const claim = signedClaim(pilot, active);

      const configured = app.claimKey;
      app.claimKey = null;
      try {
        const res = await complete(pilot, claim);
        assert.equal(res.statusCode, 503);
        assert.equal(json(res).error, 'CLAIM_KEY_NOT_CONFIGURED');
      } finally {
        app.claimKey = configured;
      }
      assert.equal(await credits(pilot), 0);
      assert.equal((await complete(pilot, claim)).statusCode, 200);
    });

    test('a claim completed before it was accepted is rejected', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot);
      const claim = signedClaim(pilot, active, { completedAtMs: active.accepted_at_ms - 1, durationTakenMs: 0 });
      assert.equal((await complete(pilot, claim)).statusCode, 400);
      assert.equal(await credits(pilot), 0);
      assert.ok(await activeMission(pilot));
    });

    test('reward above the 125% bonus cap is rejected; the cap itself is paid', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot);
      const cap = Math.floor(active.offer.reward_credits * 1.25);

      const over = signedClaim(pilot, active, { rewardCredits: cap + 1 });
      assert.equal((await complete(pilot, over)).statusCode, 400);
      assert.equal(await credits(pilot), 0);
      assert.ok(await activeMission(pilot));

      const res = await complete(pilot, signedClaim(pilot, active, { rewardCredits: cap }));
      assert.equal(res.statusCode, 200);
      assert.equal(json(res).payout, cap);
    });

    test('future completedAtMs is rejected; small clock skew is tolerated', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot);

      const future = signedClaim(pilot, active, { completedAtMs: Date.now() + 120_000 });
      assert.equal((await complete(pilot, future)).statusCode, 400);
      assert.equal(await credits(pilot), 0);
      assert.ok(await activeMission(pilot));

      const skewed = signedClaim(pilot, active, { completedAtMs: Date.now() + 30_000 });
      assert.equal((await complete(pilot, skewed)).statusCode, 200);
    });

    test('payout that would overflow the credit balance is rejected and the mission stays active', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot);
      const claim = signedClaim(pilot, active);

      await setCredits(pilot, 2_147_483_647 - claim.rewardCredits + 1);
      assert.equal((await complete(pilot, claim)).statusCode, 409);
      assert.equal(await credits(pilot), 2_147_483_647 - claim.rewardCredits + 1);
      assert.ok(await activeMission(pilot));
      assert.equal(await aboard(pilot), 2); // rolled back with the rest
      assert.deepEqual(await standings(pilot), {});
      assert.equal(await app.prisma.completedMission.count({ where: { playerId: pilot.id } }), 0);

      // Exactly reaching the maximum is allowed.
      await setCredits(pilot, 2_147_483_647 - claim.rewardCredits);
      assert.equal((await complete(pilot, claim)).statusCode, 200);
      assert.equal(await credits(pilot), 2_147_483_647);
    });

    test('a claim for another pilot is rejected', async () => {
      const pilot = await newPilot('Owner');
      const thief = await newPilot('Thief');
      const active = await acceptOk(pilot);
      const claim = signedClaim(pilot, active);

      assert.equal((await complete(thief, claim)).statusCode, 403);
      // Thief re-labels the claim as their own: valid shape, but signature covers the owner's id.
      const relabelled = { ...claim, playerShipId: thief.id };
      assert.equal((await complete(thief, relabelled)).statusCode, 404);

      assert.equal(await credits(thief), 0);
      assert.equal(await credits(pilot), 0);
    });

    test('claims must match the active mission', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot);
      const nothing = await complete(pilot, signedClaim(pilot, { ...active, mission_id: randomUUID() }));
      assert.equal(nothing.statusCode, 404);
      const wrongAccepted = signedClaim(pilot, active, { acceptedAtMs: active.accepted_at_ms - 1 });
      assert.equal((await complete(pilot, wrongAccepted)).statusCode, 400);
      const wrongDest = signedClaim(pilot, active, { destinationStationId: randomUUID() });
      assert.equal((await complete(pilot, wrongDest)).statusCode, 400);
    });

    test('settles the mission the claim names while others are held', async () => {
      const pilot = await newPilot();
      const passage = await acceptOk(pilot, signedOffer(pilot));
      const first = await acceptOk(pilot, research(pilot));
      const second = await acceptOk(pilot, research(pilot));

      const claim = signedClaim(pilot, second);
      const res = await complete(pilot, claim);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).payout, claim.rewardCredits);
      assert.equal(tokenAboard(res), 2); // a survey boarded no one, so the passage's passengers stay
      assert.deepEqual(await activeIds(pilot), [passage.mission_id, first.mission_id]);
      assert.equal((await complete(pilot, claim)).statusCode, 404);

      const landed = await complete(pilot, signedClaim(pilot, passage));
      assert.equal(landed.statusCode, 200, landed.body);
      assert.equal(tokenAboard(landed), 0);
      assert.deepEqual(await activeIds(pilot), [first.mission_id]);
      assert.equal(await credits(pilot), claim.rewardCredits + passage.offer.reward_credits + 10);
    });

    test('concurrent completions pay out and unboard once', async () => {
      const pilot = await newPilot();
      await call(pilot, 'GET', '/ship/loadout');
      await setAboard(pilot, 1);
      const active = await acceptOk(pilot, signedOffer(pilot, { required_berths: 1 }));
      const claim = signedClaim(pilot, active);
      const results = await Promise.all([1, 2, 3].map(() => complete(pilot, claim)));
      assert.equal(results.filter((r) => r.statusCode === 200).length, 1);
      assert.equal(await credits(pilot), claim.rewardCredits);
      assert.equal(await aboard(pilot), 1);
      assert.deepEqual(await standings(pilot), { independent: 5 });
    });
  });
  describe('completed mission ids', () => {
    const completedIds = async (pilot) => json(await call(pilot, 'GET', '/game/missions/active')).completed_mission_ids;
    const finish = async (pilot, active) => {
      const res = await complete(pilot, signedClaim(pilot, active, { rewardCredits: active.offer.reward_credits }));
      assert.equal(res.statusCode, 200, res.body);
    };
    const completedRow = (pilot, completedAt) =>
      ({ playerId: pilot.id, missionId: randomUUID(), rewardCredits: 0, completedAt: new Date(completedAt) });

    test('names the pilot\'s completed missions, newest first, and no running, abandoned or other pilot\'s one', async () => {
      const pilot = await newPilot();
      const other = await newPilot();
      const first = await acceptOk(pilot, research(pilot));
      const second = await acceptOk(pilot, research(pilot));
      const dropped = await acceptOk(pilot, research(pilot));
      const running = await acceptOk(pilot);
      assert.deepEqual(await completedIds(pilot), []);

      await finish(pilot, first);
      await finish(pilot, second);
      assert.equal((await abandon(pilot, dropped.mission_id)).statusCode, 200);
      await finish(other, await acceptOk(other));

      assert.deepEqual(await completedIds(pilot), [second.mission_id, first.mission_id]);
      assert.deepEqual(await activeIds(pilot), [running.mission_id]);
    });

    test('names only the last 24 hours\' completions, at most 200 of them', async () => {
      const pilot = await newPilot();
      const now = Date.now();
      const recent = Array.from({ length: 201 }, (_, i) => completedRow(pilot, now - (i + 1) * 1000));
      const old = completedRow(pilot, now - 25 * 60 * 60 * 1000);
      await app.prisma.completedMission.createMany({ data: [old] });
      assert.deepEqual(await completedIds(pilot), []);
      await app.prisma.completedMission.createMany({ data: recent });
      assert.deepEqual(await completedIds(pilot), recent.slice(0, 200).map((row) => row.missionId));
    });
  });

  describe('late completion', () => {
    const MIN = 60_000;
    const HOUR = 60 * MIN;

    test('a late claim pays the signed decayed reward, applies its negative reputation and settles as usual', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot); // a 10-minute passage
      const late = await acceptedAgo(pilot, await acceptOk(pilot, offer), 25 * MIN);
      // Completed 15 minutes after the deadline (lateness 1.5): the engine signed the passage floors.
      const claim = signedClaim(pilot, late, { completedAtMs: late.deadline_ms + 15 * MIN, rewardCredits: 500, reputationChange: -10 });

      const res = await complete(pilot, claim);
      assert.equal(res.statusCode, 200, res.body);
      const { token, ...body } = json(res);
      assert.deepEqual(body, {
        success: true, credits: 500, payout: 500, grossCredits: 500, crewShareCredits: 0, netCredits: 500, crewPayouts: [], reputation_change: -10, standings: { independent: -10 },
        xpGained: 200, currentLevel: 2, traitPointsAvailable: 1
      });
      assert.equal(app.jwt.verify(token).ship_attributes.passengers_aboard, 0);
      assert.equal(await credits(pilot), 500);
      assert.equal(await activeMission(pilot), null);
      assert.equal((await cooldown(pilot, offer.origin_station_id)).active, true);

      const row = await app.prisma.completedMission.findFirst({ where: { playerId: pilot.id } });
      assert.equal(row.missionId, offer.mission_id);
      assert.equal(row.factionId, 'independent');
      assert.equal(row.rewardCredits, 500);
      assert.equal(row.reputationChange, -10);
      const rep = await app.prisma.playerReputation.findMany({ where: { playerId: pilot.id } });
      assert.deepEqual(rep.map((r) => [r.factionId, r.standing]), [['independent', -10]]);
      assert.equal((await complete(pilot, claim)).statusCode, 404);
      assert.deepEqual(await standings(pilot), { independent: -10 });
    });

    test('the cutoff is the deadline plus three duration limits: at it the claim pays, a millisecond beyond it is refused', async () => {
      const pilot = await newPilot();
      const onTime = await acceptedAgo(pilot, await acceptOk(pilot, research(pilot)), 45 * MIN);
      const beyond = await acceptedAgo(pilot, await acceptOk(pilot, research(pilot)), 45 * MIN);
      // 10-minute limit: the cutoff is 30 minutes after the deadline.
      const refused = await complete(pilot, signedClaim(pilot, beyond, { completedAtMs: beyond.deadline_ms + 30 * MIN + 1, rewardCredits: 1000, reputationChange: 0 }));
      assert.equal(refused.statusCode, 400);
      assert.equal(json(refused).code, 'mission_expired');
      assert.equal(await credits(pilot), 0);
      assert.deepEqual(await standings(pilot), {});
      assert.equal(await app.prisma.completedMission.count({ where: { playerId: pilot.id } }), 0);
      assert.equal((await activeIds(pilot)).length, 2);

      const paid = await complete(pilot, signedClaim(pilot, onTime, { completedAtMs: onTime.deadline_ms + 30 * MIN, rewardCredits: 1000, reputationChange: 0 }));
      assert.equal(paid.statusCode, 200, paid.body);
      assert.equal(json(paid).payout, 1000);
      // A zero reputation change leaves the standing neutral and stores no row.
      assert.deepEqual(json(paid).standings, {});
      assert.deepEqual(await activeIds(pilot), [beyond.mission_id]);
    });

    test('the late window is capped at 24 hours for long missions', async () => {
      const pilot = await newPilot();
      const limit = 36 * HOUR; // three limits would be 108 hours
      const offerFor = () => research(pilot, { duration_limit_ms: limit });
      const atCap = await acceptedAgo(pilot, await acceptOk(pilot, offerFor()), limit + 25 * HOUR);
      const pastCap = await acceptedAgo(pilot, await acceptOk(pilot, offerFor()), limit + 25 * HOUR);

      const refused = await complete(pilot, signedClaim(pilot, pastCap, { completedAtMs: pastCap.deadline_ms + 24 * HOUR + 1, rewardCredits: 1000, reputationChange: 0 }));
      assert.equal(refused.statusCode, 400);
      assert.equal(json(refused).code, 'mission_expired');
      const paid = await complete(pilot, signedClaim(pilot, atCap, { completedAtMs: atCap.deadline_ms + 24 * HOUR, rewardCredits: 1000, reputationChange: 0 }));
      assert.equal(paid.statusCode, 200, paid.body);
    });

    test('a claim gaining more reputation than the offer is rejected and changes nothing', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot);
      const res = await complete(pilot, signedClaim(pilot, active, { reputationChange: 6 }));
      assert.equal(res.statusCode, 400);
      assert.equal(await credits(pilot), 0);
      assert.deepEqual(await standings(pilot), {});
      assert.ok(await activeMission(pilot));
    });

    test('standing is clamped to [-1000, 1000]', async () => {
      const pilot = await newPilot();
      await setStanding(pilot, 'independent', -995);
      const late = await acceptedAgo(pilot, await acceptOk(pilot), 25 * MIN);
      const sunk = await complete(pilot, signedClaim(pilot, late, { completedAtMs: late.deadline_ms + 15 * MIN, rewardCredits: 500, reputationChange: -10 }));
      assert.deepEqual(json(sunk).standings, { independent: -1000 });
      // The ledger keeps the signed change, not the clamped one.
      assert.equal((await app.prisma.completedMission.findFirst({ where: { playerId: pilot.id } })).reputationChange, -10);

      await setStanding(pilot, 'independent', 998);
      const active = await acceptOk(pilot);
      const raised = await complete(pilot, signedClaim(pilot, active));
      assert.deepEqual(json(raised).standings, { independent: 1000 });
    });

    test('concurrent late completions pay and apply reputation once', async () => {
      const pilot = await newPilot();
      const late = await acceptedAgo(pilot, await acceptOk(pilot), 25 * MIN);
      const claim = signedClaim(pilot, late, { completedAtMs: late.deadline_ms + 4 * MIN, rewardCredits: 1700, reputationChange: -1 });
      const results = await Promise.all([1, 2, 3, 4].map(() => complete(pilot, claim)));
      assert.equal(results.filter((r) => r.statusCode === 200).length, 1);
      assert.equal(await credits(pilot), 1700);
      assert.deepEqual(await standings(pilot), { independent: -1 });
      assert.equal(await app.prisma.completedMission.count({ where: { playerId: pilot.id } }), 1);
    });
  });

  // The engine signs charting, convoy escort and civilian hidden missions with a placeholder sponsor,
  // `faction-<security>`, that is no faction: such a mission, like one with no sponsor at all, is tied to no faction
  // and moves no standing, while its pay and experience are untouched.
  describe('missions tied to no faction', () => {
    const unsponsored = (pilot, type, factionId) => {
      const origin = randomUUID();
      return signedOffer(pilot, {
        type,
        origin_station_id: origin,
        destination_station_id: type === 'MISSION_TYPE_CHARTING' ? origin : randomUUID(),
        required_berths: 0,
        duration_limit_ms: 7_200_000,
        reward_credits: 3000,
        faction_id: factionId
      });
    };
    const CASES = [
      ['MISSION_TYPE_CHARTING', 'faction-low'],
      ['MISSION_TYPE_CONVOY_ESCORT', 'faction-low'],
      ['MISSION_TYPE_CHARTING', 'faction-high'],
      ['MISSION_TYPE_CONVOY_ESCORT', 'faction-null'],
      ['MISSION_TYPE_PASSAGE', '']
    ];
    const reputationRows = async (pilot) => [
      await app.prisma.playerReputation.count({ where: { playerId: pilot.id } }),
      await app.prisma.reputationLedger.count({ where: { playerId: pilot.id } })
    ];

    for (const [type, factionId] of CASES) {
      test(`completing a ${type} signed for '${factionId}' pays in full and moves no standing`, async () => {
        const pilot = await armedPilot(); // a convoy escort needs working weapons
        const offer = unsponsored(pilot, type, factionId);
        const active = await acceptOk(pilot, offer);
        const res = await complete(pilot, signedClaim(pilot, active, { rewardCredits: offer.reward_credits }));
        assert.equal(res.statusCode, 200, res.body);
        const body = json(res);
        assert.equal(body.payout, 3000);
        assert.ok(body.xpGained > 0, String(body.xpGained));
        assert.equal(body.reputation_change, 0);
        assert.deepEqual(body.standings, {});
        assert.equal(await credits(pilot), 3000);
        assert.deepEqual(await reputationRows(pilot), [0, 0]);
        const row = await app.prisma.completedMission.findFirst({ where: { playerId: pilot.id } });
        assert.deepEqual([row.missionId, row.factionId, row.rewardCredits, row.reputationChange], [offer.mission_id, '', 3000, 0]);
        assert.equal(await activeMission(pilot), null);
      });

      test(`abandoning a ${type} signed for '${factionId}' costs no standing but still cools the origin down`, async () => {
        const pilot = await armedPilot();
        const offer = unsponsored(pilot, type, factionId);
        // Past the free cancel window, so the abandon at the origin costs what it usually does.
        await acceptedAgo(pilot, await acceptOk(pilot, offer), 3 * 60_000);
        // Stated beforehand as it is then applied: no faction to charge, the type's cooldown at the origin.
        const cooldownMs = ABANDON_TABLE.by_type[type].cooldown_ms;
        assert.deepEqual(json(await call(pilot, 'GET', '/game/missions/active')).abandon_terms.missions, [{
          mission_id: offer.mission_id,
          faction_id: null,
          at_origin: terms(CANCELLED, 0, cooldownMs),
          away_from_origin: type === 'MISSION_TYPE_PASSAGE' ? terms(CANCELLED, 0, 0) : terms(CANCELLED, 0, cooldownMs),
          free_cancel: NOT_FREE
        }]);
        const res = await abandonAtOrigin(pilot, offer);
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(json(res).outcome, 'MISSION_ABANDON_OUTCOME_CANCELLED');
        assert.equal(json(res).reputation_change, 0);
        assert.deepEqual(json(res).standings, {});
        assert.deepEqual(await reputationRows(pilot), [0, 0]);
        const [row] = await abandonRows(pilot);
        assert.deepEqual([row.missionId, row.factionId, row.reputationLoss], [offer.mission_id, '', 0]);
        assert.equal(await credits(pilot), 0);
        assert.equal((await cooldown(pilot, offer.origin_station_id)).active, true);
      });
    }

    test('a late completion tied to no faction loses no standing either', async () => {
      const pilot = await newPilot();
      const late = await acceptedAgo(pilot, await acceptOk(pilot, unsponsored(pilot, 'MISSION_TYPE_CHARTING', 'faction-low')), 3 * 60 * 60_000);
      const res = await complete(pilot, signedClaim(pilot, late, { completedAtMs: late.deadline_ms + 30 * 60_000, rewardCredits: 1500, reputationChange: -10 }));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).reputation_change, 0);
      assert.deepEqual(json(res).standings, {});
      assert.deepEqual(await reputationRows(pilot), [0, 0]);
    });

    test('a sponsor that is one of the factions or independent still moves its standing', async () => {
      for (const factionId of ['alpha', 'independent']) {
        const pilot = await newPilot();
        const active = await acceptOk(pilot, unsponsored(pilot, 'MISSION_TYPE_CHARTING', factionId));
        const res = await complete(pilot, signedClaim(pilot, active));
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(json(res).reputation_change, 5);
        assert.deepEqual(json(res).standings, { [factionId]: 5 });
      }
    });
  });

  describe('abandon penalties', () => {
    const abandonAt = (pilot, missionId, dockedReceipt) => call(pilot, 'POST', '/game/missions/abandon', { missionId, dockedReceipt });
    const MIN = 60_000;

    test('research costs 8 reputation and starts a 15-minute cooldown at its origin, docked or in flight', async () => {
      const pilot = await newPilot();
      const offer = research(pilot);
      const active = await acceptOk(pilot, offer);

      const res = await abandon(pilot, active.mission_id);
      assert.equal(res.statusCode, 200, res.body);
      const { token, ...body } = json(res);
      assert.deepEqual(body, {
        abandoned: true,
        mission_id: offer.mission_id,
        outcome: 'MISSION_ABANDON_OUTCOME_CANCELLED',
        reputation_change: -8,
        standings: { independent: -8 }
      });
      assert.ok(app.jwt.verify(token));
      assert.equal(await credits(pilot), 0);
      const wait = await cooldown(pilot, offer.origin_station_id);
      assert.ok(wait.remaining_ms > 14 * MIN && wait.remaining_ms <= 15 * MIN, JSON.stringify(wait));
      const [row] = await abandonRows(pilot);
      assert.equal(row.missionId, offer.mission_id);
      assert.equal(row.originStationId, offer.origin_station_id);
      assert.equal(row.factionId, 'independent');
      assert.equal(row.missionType, 'RESEARCH');
      assert.equal(row.reputationLoss, -8);
      assert.equal(row.hostageMinutes, 0);
      assert.equal(row.reason, 'in_flight');

      // Docked anywhere, the terms are the same.
      const docked = await acceptOk(pilot, research(pilot));
      const there = await abandonAt(pilot, docked.mission_id, dockedReceipt(pilot));
      assert.equal(there.statusCode, 200, there.body);
      assert.equal(json(there).reputation_change, -8);
      assert.deepEqual(json(there).standings, { independent: -16 });
      assert.equal((await abandonRows(pilot)).find((r) => r.missionId === docked.mission_id).reason, 'in_port_dock');
    });

    test('a passage cancelled while docked at its origin costs 2 reputation and a 5-minute cooldown, and the passengers step off', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot);
      const active = await acceptOk(pilot, offer);
      assert.equal(await aboard(pilot), 2);
      await acceptedAgo(pilot, active, 3 * MIN); // past the free cancel window

      const res = await abandonAt(pilot, active.mission_id, receiptAtOrigin(pilot, offer));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).outcome, 'MISSION_ABANDON_OUTCOME_CANCELLED');
      assert.equal(json(res).reputation_change, -2);
      assert.deepEqual(json(res).standings, { independent: -2 });
      assert.equal(tokenAboard(res), 0);
      assert.equal(await aboard(pilot), 0);
      const wait = await cooldown(pilot, offer.origin_station_id);
      assert.ok(wait.remaining_ms > 4 * MIN && wait.remaining_ms <= 5 * MIN, JSON.stringify(wait));
      const [row] = await abandonRows(pilot);
      assert.equal(row.missionType, 'PASSAGE');
      assert.equal(row.reason, 'in_port_origin');
      assert.equal(row.reputationLoss, -2);
    });

    test('a passage abandoned in flight or at another dock costs nothing yet, starts no cooldown and keeps its passengers aboard', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot);
      await acceptOk(pilot, offer);
      const flight = await abandon(pilot);
      assert.equal(flight.statusCode, 200);
      assert.equal(json(flight).outcome, 'MISSION_ABANDON_OUTCOME_HOSTAGE');
      assert.equal(json(flight).reputation_change, 0);
      assert.deepEqual(json(flight).standings, {});
      assert.equal(tokenAboard(flight), 2);
      assert.equal(await aboard(pilot), 2);
      assert.equal((await cooldown(pilot, offer.origin_station_id)).active, false);

      // Hold the second party with the first still aboard, in a ship with room for both.
      const elsewhere = signedOffer(pilot, { required_berths: 1 });
      await acceptOk(pilot, elsewhere);
      // Docked at the same station id but in another system is another dock.
      const res = await abandonAt(pilot, elsewhere.mission_id, receiptAtOrigin(pilot, elsewhere, { systemH3: '8828308285fffff' }));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).outcome, 'MISSION_ABANDON_OUTCOME_HOSTAGE');
      assert.equal(json(res).reputation_change, 0);
      assert.equal(await aboard(pilot), 3);
      assert.equal((await cooldown(pilot, elsewhere.origin_station_id)).active, false);
      const rows = await abandonRows(pilot);
      assert.deepEqual(rows.map((r) => [r.missionId, r.reason, r.reputationLoss, r.hostageBerths]).sort(), [
        [offer.mission_id, 'in_flight', 0, 2],
        [elsewhere.mission_id, 'in_port_dock', 0, 1]
      ].sort());
      assert.deepEqual(await standings(pilot), {});
    });

    test('GET /missions/active states each held mission\'s terms, and the abandon applies exactly those', async () => {
      const pilot = await newPilot();
      const passageOffer = signedOffer(pilot);
      const researchOffer = research(pilot, { faction_id: 'alpha' });
      const passage = await acceptedAgo(pilot, await acceptOk(pilot, passageOffer), 3 * MIN); // past the free cancel window
      const survey = await acceptOk(pilot, researchOffer);
      const { abandon_terms: stated } = json(await call(pilot, 'GET', '/game/missions/active'));
      assert.deepEqual(stated, abandonTerms([
        passageTerms(passage, NOT_FREE),
        {
          mission_id: survey.mission_id,
          faction_id: 'alpha',
          at_origin: terms(CANCELLED, -8, 15 * MIN),
          away_from_origin: terms(CANCELLED, -8, 15 * MIN),
          free_cancel: freeUntil(survey)
        }
      ]));

      // The research, in flight: its away-from-origin terms.
      const inFlight = await abandon(pilot, survey.mission_id);
      assert.equal(inFlight.statusCode, 200, inFlight.body);
      const surveyTerms = stated.missions[1].away_from_origin;
      assert.equal(json(inFlight).outcome, surveyTerms.outcome);
      assert.equal(json(inFlight).reputation_change, surveyTerms.reputation_change);
      const wait = await cooldown(pilot, researchOffer.origin_station_id);
      assert.ok(wait.remaining_ms > surveyTerms.cooldown_ms - MIN && wait.remaining_ms <= surveyTerms.cooldown_ms, JSON.stringify(wait));

      // The passage, at its origin: its at-origin terms.
      const atOrigin = await abandonAt(pilot, passage.mission_id, receiptAtOrigin(pilot, passageOffer));
      assert.equal(atOrigin.statusCode, 200, atOrigin.body);
      const passageAtOrigin = stated.missions[0].at_origin;
      assert.equal(json(atOrigin).outcome, passageAtOrigin.outcome);
      assert.equal(json(atOrigin).reputation_change, passageAtOrigin.reputation_change);
      const passageWait = await cooldown(pilot, passageOffer.origin_station_id);
      assert.ok(passageWait.remaining_ms > passageAtOrigin.cooldown_ms - MIN && passageWait.remaining_ms <= passageAtOrigin.cooldown_ms,
        JSON.stringify(passageWait));
      assert.deepEqual(json(await call(pilot, 'GET', '/game/missions/active')).abandon_terms, abandonTerms());
    });

    test('a passage is stated as hostages away from its origin, and abandoned so', async () => {
      const pilot = await newPilot();
      const offer = signedOffer(pilot);
      const active = await acceptOk(pilot, offer);
      const [stated] = json(await call(pilot, 'GET', '/game/missions/active')).abandon_terms.missions;
      assert.deepEqual(stated, passageTerms(active));
      const res = await abandonAt(pilot, active.mission_id, dockedReceipt(pilot));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).outcome, stated.away_from_origin.outcome);
      assert.equal(json(res).reputation_change, stated.away_from_origin.reputation_change);
      assert.equal((await cooldown(pilot, offer.origin_station_id)).active, false);
    });

    test('a passage with no passengers is stated as cancelled anywhere, at no cost away from its origin', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot, signedOffer(pilot, { required_berths: 0 }));
      assert.deepEqual(json(await call(pilot, 'GET', '/game/missions/active')).abandon_terms.missions, [{
        mission_id: active.mission_id,
        faction_id: 'independent',
        at_origin: terms(CANCELLED, -2, 5 * MIN),
        away_from_origin: terms(CANCELLED, 0, 0),
        free_cancel: freeUntil(active)
      }]);
      const res = await abandon(pilot, active.mission_id);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).outcome, CANCELLED);
      assert.equal(json(res).reputation_change, 0);
    });

    test('a refused receipt changes nothing', async () => {
      const pilot = await newPilot();
      const offer = research(pilot);
      const active = await acceptOk(pilot, offer);
      const other = await newPilot('Other');
      for (const [receipt, code] of [
        [receiptAtOrigin(other, offer), 'docked_receipt_invalid'],
        [receiptAtOrigin(pilot, offer, { signature: Buffer.alloc(64, 7).toString('base64') }), 'docked_receipt_invalid'],
        [receiptAtOrigin(pilot, offer, { issuedAtMs: Date.now() - 10 * MIN, dockedAtMs: Date.now() - 11 * MIN }), 'docked_receipt_expired']
      ]) {
        const res = await abandonAt(pilot, active.mission_id, receipt);
        assert.equal(res.statusCode, 403, res.body);
        assert.equal(json(res).code, code);
      }
      assert.equal((await abandonAt(pilot, active.mission_id, { dockedEntityId: 'nope' })).statusCode, 400);

      const configured = app.claimKey;
      app.claimKey = null;
      try {
        const res = await abandonAt(pilot, active.mission_id, receiptAtOrigin(pilot, offer));
        assert.equal(res.statusCode, 503);
        assert.equal(json(res).error, 'CLAIM_KEY_NOT_CONFIGURED');
      } finally {
        app.claimKey = configured;
      }
      assert.deepEqual(await activeIds(pilot), [active.mission_id]);
      assert.deepEqual(await abandonRows(pilot), []);
      assert.deepEqual(await standings(pilot), {});
      assert.equal((await cooldown(pilot, offer.origin_station_id)).active, false);
    });

    test('accept-abandon churn: each abandon costs reputation, the origin cools down, and an abandoned mission is never taken again', async () => {
      const pilot = await newPilot();
      const offer = research(pilot);
      const active = await acceptOk(pilot, offer);
      assert.equal((await abandon(pilot, active.mission_id)).statusCode, 200);

      const again = await accept(pilot, research(pilot, { origin_station_id: offer.origin_station_id }));
      assert.equal(again.statusCode, 409);
      assert.equal(json(again).code, 'origin_on_cooldown');
      // Even once the cooldown has passed, the same offer is refused.
      await app.prisma.missionCooldown.deleteMany({ where: { playerId: pilot.id } });
      const same = await accept(pilot, offer);
      assert.equal(same.statusCode, 409);
      assert.equal(json(same).code, 'mission_abandoned');
      assert.deepEqual(await activeIds(pilot), []);

      // Elsewhere, each churned mission costs again.
      for (let i = 0; i < 3; i += 1) {
        const churn = await acceptOk(pilot, research(pilot));
        assert.equal((await abandon(pilot, churn.mission_id)).statusCode, 200);
      }
      assert.deepEqual(await standings(pilot), { independent: -32 });
      assert.equal((await abandonRows(pilot)).length, 4);
    });

    test('an abandon cooldown never shortens one already running at the origin', async () => {
      const pilot = await newPilot();
      const passage = signedOffer(pilot);
      const survey = research(pilot, { origin_station_id: passage.origin_station_id, origin_system_h3: passage.origin_system_h3 });
      const held = await acceptOk(pilot, passage);
      const dropped = await acceptOk(pilot, survey);
      assert.equal((await abandon(pilot, dropped.mission_id)).statusCode, 200); // 15 minutes
      await acceptedAgo(pilot, held, 3 * MIN);
      assert.equal((await abandonAt(pilot, held.mission_id, receiptAtOrigin(pilot, passage))).statusCode, 200); // 5 minutes
      const wait = await cooldown(pilot, passage.origin_station_id);
      assert.ok(wait.remaining_ms > 14 * MIN, JSON.stringify(wait));
    });

    test('a cooldown stored before abandons had their own still runs 5 minutes from completion', async () => {
      const pilot = await newPilot();
      const stationId = randomUUID();
      await app.prisma.missionCooldown.create({
        data: { playerId: pilot.id, originStationId: stationId, completedAt: new Date(Date.now() - 2 * MIN) }
      });
      const wait = await cooldown(pilot, stationId);
      assert.ok(wait.remaining_ms > 2 * MIN && wait.remaining_ms <= 3 * MIN, JSON.stringify(wait));
    });

    // Research offers from one station, so several can be held there at once.
    const sameStation = (pilot) => {
      const origin = research(pilot);
      return () => research(pilot, { origin_station_id: origin.origin_station_id, origin_system_h3: origin.origin_system_h3 });
    };
    const freeCancels = async (pilot) =>
      json(await call(pilot, 'GET', '/game/missions/active')).abandon_terms.missions.map((m) => m.free_cancel);
    const cancelAtOrigin = (pilot, offer) => abandonAt(pilot, offer.mission_id, receiptAtOrigin(pilot, offer));

    test('a cancel at the origin within 2 minutes of accepting is free', async () => {
      const pilot = await newPilot();
      const passage = signedOffer(pilot);
      const held = await acceptedAgo(pilot, await acceptOk(pilot, passage), 2 * MIN - 5_000);
      assert.deepEqual(await freeCancels(pilot), [freeUntil(held)]);

      const res = await cancelAtOrigin(pilot, passage);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).outcome, CANCELLED);
      assert.equal(json(res).reputation_change, 0);
      assert.deepEqual(json(res).standings, {});
      assert.equal(tokenAboard(res), 0);
      assert.equal(await aboard(pilot), 0);
      assert.equal(await app.prisma.reputationLedger.count({ where: { playerId: pilot.id } }), 0);
      assert.equal((await cooldown(pilot, passage.origin_station_id)).active, false);
      const [row] = await abandonRows(pilot);
      assert.deepEqual([row.reason, row.reputationLoss], ['free_cancel', 0]);
      // The mission itself is still gone for good.
      assert.equal(json(await accept(pilot, passage)).code, 'mission_abandoned');
    });

    test('2 minutes and 1 second after accepting, a cancel at the origin costs the usual terms', async () => {
      const pilot = await newPilot();
      const offer = research(pilot);
      await acceptedAgo(pilot, await acceptOk(pilot, offer), 2 * MIN + 1_000);
      assert.deepEqual(await freeCancels(pilot), [NOT_FREE]);

      const res = await cancelAtOrigin(pilot, offer);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).reputation_change, -8);
      assert.equal((await cooldown(pilot, offer.origin_station_id)).active, true);
      assert.equal((await abandonRows(pilot))[0].reason, 'in_port_origin');
    });

    test('in flight or at another dock is never free, and a paid cancel does not use up the free one', async () => {
      const pilot = await newPilot();
      const next = sameStation(pilot);
      const [flying, elsewhere, home] = [next(), next(), next()];
      for (const offer of [flying, elsewhere, home]) await acceptOk(pilot, offer);

      assert.equal(json(await abandon(pilot, flying.mission_id)).reputation_change, -8);
      assert.equal(json(await abandonAt(pilot, elsewhere.mission_id, dockedReceipt(pilot))).reputation_change, -8);
      const res = await cancelAtOrigin(pilot, home);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).reputation_change, 0);
      // The free cancel leaves the cooldown the paid ones started running.
      const wait = await cooldown(pilot, home.origin_station_id);
      assert.ok(wait.remaining_ms > 14 * MIN, JSON.stringify(wait));
    });

    test('a station gives one free cancel in 30 minutes, and each station its own', async () => {
      const pilot = await newPilot();
      const next = sameStation(pilot);
      const [first, second] = [next(), next()];
      const other = research(pilot);
      await acceptOk(pilot, first);
      const heldSecond = await acceptOk(pilot, second);
      const heldOther = await acceptOk(pilot, other);

      assert.equal(json(await cancelAtOrigin(pilot, first)).reputation_change, 0);
      assert.deepEqual(await freeCancels(pilot), [NOT_FREE, freeUntil(heldOther)]);
      const paid = await cancelAtOrigin(pilot, second);
      assert.equal(paid.statusCode, 200, paid.body);
      assert.equal(json(paid).reputation_change, -8);
      assert.equal((await cooldown(pilot, heldSecond.offer.origin_station_id)).active, true);
      assert.equal(json(await cancelAtOrigin(pilot, other)).reputation_change, 0);

      // 30 minutes after the station's free cancel, it has another.
      await app.prisma.abandonedMission.updateMany({
        where: { playerId: pilot.id, missionId: first.mission_id },
        data: { abandonedAt: new Date(Date.now() - 30 * MIN - 1_000) }
      });
      await app.prisma.missionCooldown.deleteMany({ where: { playerId: pilot.id } });
      const third = next();
      await acceptOk(pilot, third);
      assert.equal(json(await cancelAtOrigin(pilot, third)).reputation_change, 0);
    });

    test('of two concurrent cancels at a station, one is free', async () => {
      for (let i = 0; i < 3; i += 1) {
        const pilot = await newPilot();
        const next = sameStation(pilot);
        const offers = [next(), next()];
        for (const offer of offers) await acceptOk(pilot, offer);

        const results = await Promise.all(offers.map((offer) => cancelAtOrigin(pilot, offer)));
        assert.deepEqual(results.map((r) => r.statusCode), [200, 200]);
        assert.deepEqual(results.map((r) => json(r).reputation_change).sort(), [-8, 0]);
        assert.deepEqual((await abandonRows(pilot)).map((row) => row.reason).sort(), ['free_cancel', 'in_port_origin']);
        assert.deepEqual(await standings(pilot), { independent: -8 });
      }
    });

    test('the standing floor is -1000', async () => {
      const pilot = await newPilot();
      await setStanding(pilot, 'independent', -995);
      const active = await acceptOk(pilot, research(pilot));
      const res = await abandon(pilot, active.mission_id);
      assert.equal(json(res).reputation_change, -8);
      assert.deepEqual(json(res).standings, { independent: -1000 });
    });

    test('concurrent abandons of one mission penalise once', async () => {
      const pilot = await newPilot();
      const active = await acceptOk(pilot, research(pilot));
      const results = await Promise.all([1, 2, 3, 4].map(() => abandon(pilot, active.mission_id)));
      assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 404, 404, 404]);
      assert.deepEqual(await standings(pilot), { independent: -8 });
      assert.equal((await abandonRows(pilot)).length, 1);
    });

    test('a concurrent abandon and completion settle the mission one way only', async () => {
      for (let i = 0; i < 3; i += 1) {
        const pilot = await newPilot();
        const active = await acceptOk(pilot, research(pilot));
        const claim = signedClaim(pilot, active);
        const [quit, done] = await Promise.all([abandon(pilot, active.mission_id), complete(pilot, claim)]);
        const abandoned = quit.statusCode === 200;
        assert.notEqual(abandoned, done.statusCode === 200, `${quit.statusCode} ${done.statusCode}`);
        assert.equal(await credits(pilot), abandoned ? 0 : claim.rewardCredits);
        assert.deepEqual(await standings(pilot), { independent: abandoned ? -8 : 5 });
        assert.equal((await abandonRows(pilot)).length, abandoned ? 1 : 0);
        assert.equal(await app.prisma.completedMission.count({ where: { playerId: pilot.id } }), abandoned ? 0 : 1);
        assert.deepEqual(await activeIds(pilot), []);
      }
    });
  });

  describe('survey surveyor', () => {
    const survey = (pilot, overrides = {}) => research(pilot, { required_berths: 1, ...overrides });

    test('with one free berth a survey boards its surveyor; with none it is refused', async () => {
      const pilot = await newPilot();
      await call(pilot, 'GET', '/ship/loadout'); // creates the ship row; Tier 1 has 3 berths
      await setAboard(pilot, 2);
      const res = await accept(pilot, survey(pilot));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(tokenAboard(res), 3);
      assert.equal(await aboard(pilot), 3);

      const full = await accept(pilot, survey(pilot));
      assert.equal(full.statusCode, 400);
      assert.equal(json(full).code, 'insufficient_berths');
      assert.equal(json(full).available_berths, 0);
      assert.equal((await activeIds(pilot)).length, 1);
      assert.equal(await aboard(pilot), 3);
    });

    test('a hold full of passage passengers blocks a survey, and a survey blocks a passage', async () => {
      const pilot = await newPilot();
      await acceptOk(pilot, signedOffer(pilot, { required_berths: 3 }));
      assert.equal(await aboard(pilot), 3);
      const blocked = await accept(pilot, survey(pilot));
      assert.equal(blocked.statusCode, 400);
      assert.equal(json(blocked).code, 'insufficient_berths');
      assert.equal(json(blocked).available_berths, 0);

      const other = await newPilot();
      await acceptOk(other, survey(other));
      const passage = await accept(other, signedOffer(other, { required_berths: 3 }));
      assert.equal(json(passage).code, 'insufficient_berths');
      assert.equal(json(passage).available_berths, 2);
    });

    test('the surveyor steps off at completion', async () => {
      const pilot = await newPilot();
      await call(pilot, 'GET', '/ship/loadout');
      await setAboard(pilot, 1);
      const active = await acceptOk(pilot, survey(pilot));
      assert.equal(await aboard(pilot), 2);
      const res = await complete(pilot, signedClaim(pilot, active));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(tokenAboard(res), 1);
      assert.equal(await aboard(pilot), 1);
      assert.equal(json(await accept(pilot, survey(pilot))).active.offer.required_berths, 1);
    });

    test('the surveyor steps off at abandon, in flight and in port, with the research terms', async () => {
      const pilot = await newPilot();
      const flying = await acceptOk(pilot, survey(pilot));
      assert.equal(await aboard(pilot), 1);
      const res = await abandon(pilot, flying.mission_id);
      assert.equal(json(res).reputation_change, -8);
      assert.equal(tokenAboard(res), 0);
      assert.equal(await aboard(pilot), 0);

      const offer = survey(pilot, { origin_station_id: randomUUID() });
      const docked = await acceptOk(pilot, offer);
      assert.equal(await aboard(pilot), 1);
      await acceptedAgo(pilot, docked, 3 * 60_000); // past the free cancel window
      const inPort = await call(pilot, 'POST', '/game/missions/abandon', {
        missionId: docked.mission_id,
        dockedReceipt: receiptAtOrigin(pilot, offer)
      });
      assert.equal(inPort.statusCode, 200, inPort.body);
      assert.equal(json(inPort).reputation_change, -8);
      assert.equal(tokenAboard(inPort), 0);
      assert.equal(await aboard(pilot), 0);
      assert.equal((await abandonRows(pilot)).filter((r) => r.reason === 'in_port_origin').length, 1);
    });
  });
});
