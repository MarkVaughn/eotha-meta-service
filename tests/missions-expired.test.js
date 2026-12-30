// A held mission too late to hand in closes by itself (src/lib/mission-abandon.js): at the next request that reads or
// changes the pilot's missions, as an abandon away from the origin, less the cooldown and the crew's morale.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, sign } from 'node:crypto';
import { addCrew, app, call, closeApp, dockedReceipt, json, newPilot, receiptAtOrigin, rtseKey, signedOffer } from './helpers.js';
import { ABANDON_TERMS, EXPIRED_CLOSE_GRACE_MS, isPastClose, lateCutoffMs } from '../src/config/missions.js';
import { canonicalClaimPayload } from '../src/lib/mission-claim.js';
import { canonicalCustomsSeizurePayload } from '../src/lib/customs-seizure.js';

before(async () => { await app.ready(); });
after(closeApp);

const MIN = 60_000;
const LIMIT = 10 * MIN;
// How long after its acceptance a mission of a 10-minute limit reaches its cutoff: the limit and three more.
const CUTOFF = 4 * LIMIT;
const [PERFECTIONIST, LOYALIST] = ['Q15', 'Q16'];

const offerOf = (pilot, type, overrides = {}) => signedOffer(pilot, {
  type, required_berths: 0, duration_limit_ms: LIMIT, faction_id: 'alpha', ...overrides
});
const passage = (pilot, overrides = {}) => offerOf(pilot, 'MISSION_TYPE_PASSAGE', { required_berths: 2, ...overrides });
const research = (pilot, overrides = {}) => offerOf(pilot, 'MISSION_TYPE_RESEARCH', overrides);
const OFFERS = {
  MISSION_TYPE_PASSAGE: passage,
  MISSION_TYPE_RESEARCH: research,
  MISSION_TYPE_GATHER: (pilot) => offerOf(pilot, 'MISSION_TYPE_GATHER', {
    resource_type: 'TITANIUM', min_grade: 4, quantity_m3: 20, source_body_id: randomUUID(),
    source_system_h3: '8828308281fffff', source_node_h3: '8c28308281001ff', source_lat: 37.7, source_lng: -122.4
  }),
  MISSION_TYPE_CHARTING: (pilot) => offerOf(pilot, 'MISSION_TYPE_CHARTING'),
  MISSION_TYPE_CONVOY_ESCORT: (pilot) => offerOf(pilot, 'MISSION_TYPE_CONVOY_ESCORT'),
  MISSION_TYPE_BOUNTY: (pilot) => offerOf(pilot, 'MISSION_TYPE_BOUNTY'),
  MISSION_TYPE_RESCUE_PASSAGE: (pilot) => offerOf(pilot, 'MISSION_TYPE_RESCUE_PASSAGE', { required_berths: 2 })
};

const accept = (pilot, offer) => call(pilot, 'POST', '/game/missions/accept', { offer, dockedReceipt: receiptAtOrigin(pilot, offer) });
async function hold(pilot, offer) {
  const res = await accept(pilot, offer);
  assert.equal(res.statusCode, 200, res.body);
  return json(res).active;
}
// Moves a held mission's acceptance into the past, so that its cutoff was `pastCutoffMs` ago.
async function age(pilot, active, pastCutoffMs = EXPIRED_CLOSE_GRACE_MS + MIN) {
  const acceptedAt = new Date(Date.now() - CUTOFF - pastCutoffMs);
  await app.prisma.playerMission.updateMany({ where: { playerId: pilot.id, missionId: active.mission_id }, data: { acceptedAt } });
  return { ...active, accepted_at_ms: acceptedAt.getTime(), deadline_ms: acceptedAt.getTime() + LIMIT };
}
const expiredHeld = async (pilot, offer) => age(pilot, await hold(pilot, offer));
const read = async (pilot) => {
  const res = await call(pilot, 'GET', '/game/missions/active');
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
};
const abandon = (pilot, missionId) => call(pilot, 'POST', '/game/missions/abandon', { missionId });
function claimFor(pilot, active) {
  const claim = {
    missionId: active.mission_id,
    playerShipId: pilot.id,
    destinationStationId: active.offer.destination_station_id,
    acceptedAtMs: active.accepted_at_ms,
    completedAtMs: active.accepted_at_ms + MIN,
    durationTakenMs: MIN,
    rewardCredits: active.offer.reward_credits,
    reputationChange: active.offer.reputation_change
  };
  claim.signature = sign(null, canonicalClaimPayload(claim), rtseKey).toString('base64');
  return claim;
}
const complete = (pilot, active) => call(pilot, 'POST', '/game/missions/complete', { claim: claimFor(pilot, active) });
const rows = (pilot) => app.prisma.abandonedMission.findMany({ where: { playerId: pilot.id } });
const ledger = (pilot) => app.prisma.reputationLedger.findMany({ where: { playerId: pilot.id, reason: 'MISSION_ABANDONED' } });
const tokenOf = (token) => app.jwt.verify(token);
const aboard = async (pilot) =>
  (await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } })).passengersAboard;
// A pilot whose ship has working weapons, which a convoy escort and a bounty ask for.
async function armedPilot() {
  const pilot = await newPilot('Late');
  await call(pilot, 'GET', '/ship/loadout');
  await app.prisma.shipComponentRecord.updateMany({ where: { spaceship: { playerId: pilot.id }, type: 'WEAPONS' }, data: { tier: 1 } });
  return pilot;
}

test('a mission closes only once its cutoff is more than 10 minutes past', () => {
  assert.equal(EXPIRED_CLOSE_GRACE_MS, 10 * MIN);
  const due = lateCutoffMs(1_000_000 + LIMIT, LIMIT) + EXPIRED_CLOSE_GRACE_MS;
  assert.equal(isPastClose(1_000_000, LIMIT, due), false);
  assert.equal(isPastClose(1_000_000, LIMIT, due + 1), true);
});

describe('a mission past its last hand-in', () => {
  test('nothing changes within the 10 minutes, and a claim signed before the cutoff still pays', async () => {
    const pilot = await newPilot('Late');
    const active = await age(pilot, await hold(pilot, research(pilot)), EXPIRED_CLOSE_GRACE_MS - MIN);
    const body = await read(pilot);
    assert.deepEqual(body.missions.map((m) => m.mission_id), [active.mission_id]);
    assert.equal(body.cancelled_missions, undefined);
    assert.equal(body.token, undefined);
    const res = await complete(pilot, active);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(await rows(pilot), []);
  });

  for (const [type, make] of Object.entries(OFFERS)) {
    test(`${type} closes at the abandon's standing cost, with no cooldown`, async () => {
      const pilot = await armedPilot();
      const offer = make(pilot);
      if (type === 'MISSION_TYPE_RESCUE_PASSAGE') {
        // Accepted in flight: it needs no receipt.
        const res = await call(pilot, 'POST', '/game/missions/accept', { offer });
        assert.equal(res.statusCode, 200, res.body);
        await age(pilot, json(res).active);
      } else {
        await expiredHeld(pilot, offer);
      }
      // A passage away from its origin costs nothing until its party is dropped.
      const change = type === 'MISSION_TYPE_PASSAGE' ? 0 : ABANDON_TERMS[type].reputation;

      const body = await read(pilot);
      assert.deepEqual(body.missions, []);
      assert.equal(body.cancelled_missions.length, 1);
      const [cancelled] = body.cancelled_missions;
      assert.deepEqual([cancelled.mission_id, cancelled.reason, cancelled.reputation_change], [offer.mission_id, 'expired', change]);
      assert.deepEqual(body.cancelled_mission, cancelled);
      assert.equal(body.standings.alpha ?? 0, change);
      assert.equal(tokenOf(body.token).factions.alpha, change);

      const [row] = await rows(pilot);
      assert.deepEqual([row.missionId, row.reason, row.reputationLoss], [offer.mission_id, 'expired', change]);
      assert.equal((await ledger(pilot)).length, change === 0 ? 0 : 1);
      assert.equal(await app.prisma.missionCooldown.count({ where: { playerId: pilot.id } }), 0);
      const hostage = type === 'MISSION_TYPE_PASSAGE';
      assert.equal(await aboard(pilot), hostage ? 2 : 0);
      assert.equal(tokenOf(body.token).ship_attributes.passengers_aboard, hostage ? 2 : 0);

      // It is told once, and can never be taken again.
      const again = await read(pilot);
      assert.equal(again.cancelled_missions, undefined);
      assert.equal(again.token, undefined);
      if (type !== 'MISSION_TYPE_RESCUE_PASSAGE') {
        const refused = await accept(pilot, offer);
        assert.deepEqual([refused.statusCode, json(refused).code], [409, 'mission_abandoned']);
      }
    });
  }

  test("a passage's party stays aboard as hostages, their clock started at the close", async () => {
    const pilot = await newPilot('Late');
    const offer = passage(pilot);
    await expiredHeld(pilot, offer);
    const before = Date.now();
    const body = await read(pilot);
    const { hostage } = body.cancelled_missions[0];
    assert.equal(hostage.mission_id, offer.mission_id);
    assert.equal(hostage.required_berths, 2);
    assert.equal(hostage.accrued_penalty, 0);
    assert.ok(hostage.hostage_started_at_ms >= before);
    assert.deepEqual(body.hostages.map((h) => h.mission_id), [offer.mission_id]);
    const res = await call(pilot, 'POST', '/game/missions/disembark', { missionId: offer.mission_id, dockedReceipt: dockedReceipt(pilot) });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).time_penalty, 0);
    assert.equal(await aboard(pilot), 0);
  });

  test('costs no crew morale and uses up no free cancel', async () => {
    const pilot = await newPilot('Late');
    const crew = await addCrew(pilot, { crewClass: 'PILOT', quirkId: PERFECTIONIST });
    const offer = research(pilot);
    const active = await hold(pilot, offer);
    await app.prisma.crewMember.update({ where: { id: crew.id }, data: { morale: 75 } });
    await age(pilot, active);
    await read(pilot);
    assert.equal((await app.prisma.crewMember.findUnique({ where: { id: crew.id } })).morale, 75);

    const next = research(pilot, { origin_station_id: offer.origin_station_id });
    await hold(pilot, next);
    const { abandon_terms: terms } = await read(pilot);
    assert.equal(terms.missions[0].free_cancel.available, true);
  });

  test('two requests at once charge it once', async () => {
    const pilot = await newPilot('Late');
    await expiredHeld(pilot, research(pilot));
    await Promise.all([read(pilot), read(pilot), read(pilot)]);
    assert.equal((await rows(pilot)).length, 1);
    assert.equal((await ledger(pilot)).length, 1);
    assert.equal((await read(pilot)).standings.alpha, ABANDON_TERMS.MISSION_TYPE_RESEARCH.reputation);
  });

  test('accept frees the slot and the berths at once, and a later read tells of the close', async () => {
    const pilot = await newPilot('Late');
    const old = passage(pilot);
    await expiredHeld(pilot, old);
    // The party of the old passage stays aboard, so the next one boards beside it.
    const next = passage(pilot, { required_berths: 1 });
    const res = await accept(pilot, next);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).cancelled_missions, undefined);
    assert.equal(tokenOf(json(res).token).ship_attributes.passengers_aboard, 3);
    const body = await read(pilot);
    assert.deepEqual(body.cancelled_missions.map((m) => m.mission_id), [old.mission_id]);
    assert.ok(body.token);

    const gather = await newPilot('Late');
    await expiredHeld(gather, OFFERS.MISSION_TYPE_GATHER(gather));
    assert.equal((await accept(gather, OFFERS.MISSION_TYPE_GATHER(gather))).statusCode, 200);
  });

  test('a claim or an abandon for it is answered mission_expired', async () => {
    const pilot = await newPilot('Late');
    const active = await expiredHeld(pilot, research(pilot));
    // The claim closes it, and a repeat finds it closed.
    for (const res of [await complete(pilot, active), await complete(pilot, active), await abandon(pilot, active.mission_id)]) {
      assert.deepEqual([res.statusCode, json(res).code], [400, 'mission_expired'], res.body);
    }
    assert.equal((await rows(pilot)).length, 1);
    assert.equal((await abandon(pilot, randomUUID())).statusCode, 404);

    const other = await newPilot('Late');
    const second = await expiredHeld(other, research(other));
    const first = await abandon(other, second.mission_id);
    assert.deepEqual([first.statusCode, json(first).code], [400, 'mission_expired']);
    assert.equal((await abandon(other)).statusCode, 400);
  });

  test('an abandon naming none drops no other mission for one just closed', async () => {
    const pilot = await newPilot('Late');
    const kept = research(pilot);
    await hold(pilot, kept);
    await expiredHeld(pilot, research(pilot));
    const res = await abandon(pilot);
    assert.deepEqual([res.statusCode, json(res).code], [400, 'mission_expired']);
    assert.deepEqual((await read(pilot)).missions.map((m) => m.mission_id), [kept.mission_id]);
  });

  test('another route that reads the missions closes it too, and its token carries what that leaves', async () => {
    const pilot = await newPilot('Late');
    await addCrew(pilot, { crewClass: 'PILOT', quirkId: LOYALIST, homeFactionId: 'beta' });
    const offer = research(pilot);
    await expiredHeld(pilot, offer);
    const res = await call(pilot, 'POST', '/game/missions/crew-opinions', { offers: [research(pilot)] });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await rows(pilot))[0]?.reason, 'expired');
    const body = await read(pilot);
    assert.deepEqual(body.cancelled_missions.map((m) => m.mission_id), [offer.mission_id]);
    assert.equal(tokenOf(body.token).factions.alpha, ABANDON_TERMS.MISSION_TYPE_RESEARCH.reputation);
  });

  test('a covert contraband mission is still charged by a customs capture that arrives later', async () => {
    const pilot = await newPilot('Late');
    const offer = research(pilot, {
      visibility: 'MISSION_VISIBILITY_COVERT', archetype: 'MISSION_ARCHETYPE_SABOTEUR_INSERTION',
      reputation_change: 25, opposed_faction_id: 'beta', opposed_reputation_change: -15,
      clandestine_bonus_credits: 625, carries_contraband_or_operative: true
    });
    await expiredHeld(pilot, offer);
    assert.equal((await read(pilot)).standings.alpha, ABANDON_TERMS.MISSION_TYPE_RESEARCH.reputation);
    assert.ok((await rows(pilot))[0].offer);

    const claim = {
      pilotId: pilot.id, stationEntityId: randomUUID(), systemH3: '8828308281fffff', controllingFactionId: 'beta',
      missionId: offer.mission_id, inspectionOutcome: 4, captureTier: 3, exposureScoreMilli: 74500,
      seizedAtMs: Date.now() - 1000, nonce: randomBytes(16).toString('base64')
    };
    claim.signature = sign(null, canonicalCustomsSeizurePayload(claim), rtseKey).toString('base64');
    const res = await call(pilot, 'POST', '/game/missions/seizure', { claim });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).mission_failed, true);
    const alpha = json(res).reputation_changes.find((change) => change.faction_id === 'alpha');
    // The close's charge is returned, so the capture's replaces it.
    assert.ok(alpha.delta < 0);
    assert.equal(json(res).standings.alpha, ABANDON_TERMS.MISSION_TYPE_RESEARCH.reputation + alpha.delta);
  });
});
