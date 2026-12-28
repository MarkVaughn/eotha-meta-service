import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID, sign } from 'node:crypto';
import {
  app, call, closeApp, credits, internalRtseHeaders, json, newPilot, receiptAtOrigin, rtseKey, setCredits, signedOffer
} from './helpers.js';
import {
  PenaltyAckStatus,
  PenaltyDelivery,
  PenaltyDeliveryAck,
  PenaltyKind,
  PenaltyRejectionReason
} from '../src/lib/contracts/penalty.js';
import {
  CUSTOMS_BRIBE_DOMAIN,
  bribeClaimCharge,
  canonicalCustomsBribePayload,
  claimFromProto,
  customsBribeClaimProblem,
  customsBribeDeliveryId,
  verifyCustomsBribeClaim
} from '../src/lib/customs-bribe.js';
import { canonicalClaimPayload } from '../src/lib/mission-claim.js';
import { missionOfferVersion } from '../src/lib/mission-offer.js';

before(async () => { await app.ready(); });
after(closeApp);

// The customs-bribe vector of eotha-contracts `testdata/penalty_delivery_vectors.json` (1.57.0), signed with the
// contracts' fixed test key (seed 0x07 x32): a 4500 credit bribe at a beta station for mission-1.
const VECTOR = Object.freeze({
  deliveryId: 'CUSTOMS_BRIBE:pilot-1:abababababababababababababababab',
  proofHashHex: '73976b390c6fa876b727c981f3e6c0f1b63aba78910c7346d67152eb6e8faa5b',
  signingPayloadHex:
    '454f5448415f435553544f4d535f42524942455f56310700000070696c6f742d31070707070707470787070707070707070f0000003838323833303832383166666666660400000062657461090000006d697373696f6e2d319411000000000000f9464230a1010000abababababababababababababababab',
  deliveryWireHex:
    '0a36435553544f4d535f42524942453a70696c6f742d313a616261626162616261626162616261626162616261626162616261626162616210071887938982933482019b010a0770696c6f742d311210070707070707470787070707070707071a0f3838323833303832383166666666662204626574612a096d697373696f6e2d3130942338f98d898293344210abababababababababababababababab4a40d0fbe36f8d8d5c2af4696be6006cecf04f6bd8d961a61763be7db5ea2f686ac3459887d92bce6beb422758fef55c14e428d931b27125d8c8a48a616b8564cd00'
});
const vectorKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
  format: 'der',
  type: 'pkcs8'
});

// The engine's encoder, written out here rather than imported from src/lib/customs-bribe.js, so the verifier is checked
// against an independent implementation.
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const str = (s) => Buffer.concat([u32(Buffer.byteLength(s)), Buffer.from(s, 'utf8')]);
const bribeBytes = (c) => Buffer.concat([
  Buffer.from('EOTHA_CUSTOMS_BRIBE_V1', 'ascii'), str(c.pilotId), Buffer.from(c.stationEntityId), str(c.systemH3),
  str(c.controllingFactionId), str(c.missionId), u64(c.amountCredits), u64(c.paidAtMs), Buffer.from(c.nonce)
]);
const raw = (response) => Buffer.isBuffer(response.rawPayload) ? response.rawPayload : Buffer.from(response.body, 'binary');

/**
 * The PenaltyDelivery the engine would send for a bribe `pilot` paid, signed with `key`: 400 credits at a beta station
 * for no mission unless `claim` overrides the signed fields. `envelope` overrides the delivery's own.
 */
function customsBribe(pilot, claim = {}, { key = rtseKey, envelope = {} } = {}) {
  const source = {
    pilotId: pilot.id,
    stationEntityId: randomBytes(16),
    systemH3: '8828308281fffff',
    controllingFactionId: 'beta',
    missionId: '',
    amountCredits: '400',
    paidAtMs: String(Date.now() - 1_000),
    nonce: randomBytes(16),
    ...claim
  };
  return PenaltyDelivery.create({
    deliveryId: `CUSTOMS_BRIBE:${source.pilotId}:${Buffer.from(source.nonce).toString('hex')}`,
    kind: PenaltyKind.PENALTY_KIND_CUSTOMS_BRIBE,
    emittedAtMs: source.paidAtMs,
    customsBribe: { ...source, signature: sign(null, bribeBytes(source), key) },
    ...envelope
  });
}

async function deliver(delivery) {
  const response = await app.inject({
    method: 'POST',
    url: '/internal/v1/rtse/penalty-events',
    headers: { ...internalRtseHeaders, 'content-type': 'application/x-protobuf' },
    payload: Buffer.from(PenaltyDelivery.encode(delivery).finish())
  });
  assert.equal(response.statusCode, 200, response.body);
  return PenaltyDeliveryAck.decode(raw(response));
}
const applied = async (delivery) => {
  const ack = await deliver(delivery);
  assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED, delivery.deliveryId);
  return ack;
};

const revisionOf = async (pilot) => (await app.prisma.player.findUnique({ where: { id: pilot.id } })).authorityRevision;
const ledgerOf = (pilot) => app.prisma.customsBribeLedger.findMany({ where: { pilotId: pilot.id }, orderBy: { createdAt: 'asc' } });
const creditRows = async (pilot, reason) =>
  (await app.prisma.creditLedger.findMany({ where: { playerId: pilot.id, reason }, orderBy: { id: 'asc' } }))
    .map((row) => [row.amount, row.referenceId]);

// A held covert mission and its completion claim, as the client relays them.
const covert = (pilot, overrides = {}) => signedOffer(pilot, {
  visibility: 'MISSION_VISIBILITY_COVERT', archetype: 'MISSION_ARCHETYPE_SABOTEUR_INSERTION',
  faction_id: 'alpha', reputation_change: 25, opposed_faction_id: 'beta', opposed_reputation_change: -15,
  clandestine_bonus_credits: 625, carries_contraband_or_operative: true, ...overrides
});
async function take(pilot, offer = covert(pilot)) {
  const response = await call(pilot, 'POST', '/game/missions/accept', { offer, dockedReceipt: receiptAtOrigin(pilot, offer) });
  assert.equal(response.statusCode, 200, response.body);
  return json(response).active;
}
const claimFor = (pilot, active, overrides = {}) => {
  const claim = {
    missionId: active.mission_id, playerShipId: pilot.id, destinationStationId: active.offer.destination_station_id,
    acceptedAtMs: active.accepted_at_ms, completedAtMs: active.accepted_at_ms + 1000, durationTakenMs: 1000,
    rewardCredits: active.offer.reward_credits, reputationChange: active.offer.reputation_change,
    wasDetected: false, exposureScoreMilli: 22000, opposedReputationChange: 0, bribePaidCredits: 0, ...overrides
  };
  claim.signature = sign(null, canonicalClaimPayload(claim, false, missionOfferVersion(active.offer)), rtseKey).toString('base64');
  return claim;
};
const complete = (pilot, claim) => call(pilot, 'POST', '/game/missions/complete', { claim });
// The mission's bribe, as the engine delivers it.
const bribeFor = (pilot, active, amountCredits) => customsBribe(pilot, { missionId: active.mission_id, amountCredits: String(amountCredits) });

describe('customs bribe claims', () => {
  describe('the claim', () => {
    test('reproduces the contract vector: wire bytes, signing payload, signature, delivery id and proof hash', () => {
      const wire = Buffer.from(VECTOR.deliveryWireHex, 'hex');
      const delivery = PenaltyDelivery.decode(wire);
      assert.equal(delivery.kind, PenaltyKind.PENALTY_KIND_CUSTOMS_BRIBE);
      assert.equal(Buffer.from(PenaltyDelivery.encode(delivery).finish()).toString('hex'), VECTOR.deliveryWireHex);
      assert.equal(createHash('sha256').update(wire).digest('hex'), VECTOR.proofHashHex);

      const claim = claimFromProto(delivery.customsBribe);
      assert.deepEqual(
        [claim.pilotId, claim.stationEntityId.toString('hex'), claim.systemH3, claim.controllingFactionId, claim.missionId,
          claim.amountCredits, claim.paidAtMs],
        ['pilot-1', '07070707070747078707070707070707', '8828308281fffff', 'beta', 'mission-1', 4500, 1_791_811_012_345]
      );
      assert.equal(CUSTOMS_BRIBE_DOMAIN.length, 22);
      assert.equal(canonicalCustomsBribePayload(claim).toString('hex'), VECTOR.signingPayloadHex);
      assert.equal(bribeBytes(delivery.customsBribe).toString('hex'), VECTOR.signingPayloadHex);
      assert.equal(customsBribeDeliveryId(claim), VECTOR.deliveryId);
      assert.equal(delivery.deliveryId, VECTOR.deliveryId);
      assert.equal(customsBribeClaimProblem(claim), null);
      const publicKey = createPublicKey(vectorKey);
      assert.equal(verifyCustomsBribeClaim(claim, publicKey), true);

      // Every part the settlement acts on is signed.
      for (const change of [
        { pilotId: 'pilot-2' }, { stationEntityId: Buffer.alloc(16, 8) }, { systemH3: '8828308283fffff' },
        { controllingFactionId: 'alpha' }, { controllingFactionId: '' }, { missionId: 'mission-2' }, { missionId: '' },
        { amountCredits: 4499 }, { paidAtMs: claim.paidAtMs + 1 }, { nonce: Buffer.alloc(16, 0xac) }
      ]) {
        assert.equal(verifyCustomsBribeClaim({ ...claim, ...change }, publicKey), false, Object.keys(change).join());
      }
      assert.equal(verifyCustomsBribeClaim(claim, app.claimKey.key), false, 'another key');
      assert.equal(verifyCustomsBribeClaim({ ...claim, nonce: Buffer.alloc(15) }, publicKey), false, 'never throws');
      assert.equal(verifyCustomsBribeClaim({ ...claim, stationEntityId: Buffer.alloc(15) }, publicKey), false, 'never throws');
      assert.equal(verifyCustomsBribeClaim({ ...claim, signature: Buffer.alloc(63) }, publicKey), false);
    });

    test('the verifier rules: a 16 byte station and nonce and an amount above 0; an empty mission and faction are valid', () => {
      const claim = claimFromProto(customsBribe({ id: randomUUID() }).customsBribe);
      assert.equal(customsBribeClaimProblem(claim), null);
      assert.equal(customsBribeClaimProblem({ ...claim, missionId: '', controllingFactionId: '' }), null);
      assert.match(customsBribeClaimProblem({ ...claim, amountCredits: 0 }), /amount_credits/);
      assert.match(customsBribeClaimProblem({ ...claim, nonce: Buffer.alloc(15) }), /nonce/);
      assert.match(customsBribeClaimProblem({ ...claim, stationEntityId: Buffer.alloc(17) }), /station_entity_id/);
      // No clock: a bribe paid long ago still settles.
      assert.equal(customsBribeClaimProblem({ ...claim, paidAtMs: 1 }), null);
      // An amount past what a number holds exactly is not read as a smaller one.
      assert.equal(claimFromProto({ ...customsBribe({ id: randomUUID() }).customsBribe, amountCredits: '18446744073709551615' }), null);
    });

    test('what a bribe claim charges is what it adds to max(D, C)', () => {
      // [D before, C, the claim's amount] -> charged
      for (const [before, completion, amount, charged] of [
        [0, 0, 4500, 4500], // the bribe claim arrives first
        [0, 4500, 4500, 0], // the completion claim already charged it
        [0, 0, 2000, 2000], [2000, 0, 2500, 2500], // two bribes over one mission
        [2000, 4500, 2500, 0], // the second of them after the completion claim
        [0, 3000, 4500, 1500], // a completion claim that signed less than the engine delivers
        [4500, 4500, 500, 500] // a further bribe beyond what the completion claim signed
      ]) {
        assert.equal(bribeClaimCharge(before, completion, amount), BigInt(charged), JSON.stringify([before, completion, amount]));
      }
    });
  });

  describe('delivery', () => {
    test('charges the bribe once per nonce, records it and raises the authority revision', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 1000);
      const revision = await revisionOf(pilot);
      const delivery = customsBribe(pilot);
      const first = await deliver(delivery);
      assert.equal(first.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
      assert.equal(first.deliveryId, delivery.deliveryId);
      assert.ok(first.projection, 'an applied ack carries the enforcement projection');
      assert.equal(await credits(pilot), 600);
      assert.equal(await revisionOf(pilot), revision + 1n);
      const nonce = Buffer.from(delivery.customsBribe.nonce).toString('hex');
      const [row, ...rest] = await ledgerOf(pilot);
      assert.equal(rest.length, 0);
      assert.deepEqual(
        [row.nonce, row.missionId, row.controllingFactionId, row.systemH3, row.amountCredits, row.chargedCredits, row.takenCredits,
          row.authorityRevision],
        [nonce, '', 'beta', '8828308281fffff', 400n, 400n, 400, revision + 1n]
      );
      assert.match(row.stationEntityId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      assert.deepEqual(await creditRows(pilot, 'CUSTOMS_BRIBE'), [[-400, nonce]]);

      // At-least-once: the same bytes again change nothing.
      const replay = await deliver(delivery);
      assert.equal(replay.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
      assert.ok(replay.projection);
      assert.equal(await credits(pilot), 600);
      assert.equal(await revisionOf(pilot), revision + 1n);
      assert.equal((await ledgerOf(pilot)).length, 1);
    });

    test('concurrent copies of one delivery charge once', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 1000);
      const delivery = customsBribe(pilot);
      const acks = await Promise.all([deliver(delivery), deliver(delivery), deliver(delivery)]);
      assert.deepEqual(acks.map((ack) => ack.status).sort(), [
        PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE
      ].sort());
      assert.equal(await credits(pilot), 600);
    });

    test('a pilot who cannot pay is never refused: the balance goes to zero and nothing is owed', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 150);
      await applied(customsBribe(pilot, { amountCredits: '4500' }));
      assert.equal(await credits(pilot), 0);
      const [row] = await ledgerOf(pilot);
      assert.deepEqual([row.amountCredits, row.chargedCredits, row.takenCredits], [4500n, 4500n, 150]);
      assert.equal(await app.prisma.customsFine.count({ where: { playerId: pilot.id } }), 0);
      // A pilot with nothing at all is still answered APPLIED, with no ledger row for a change of 0.
      const broke = await newPilot();
      await applied(customsBribe(broke));
      assert.equal(await credits(broke), 0);
      assert.deepEqual(await creditRows(broke, 'CUSTOMS_BRIBE'), []);
      assert.equal((await ledgerOf(broke))[0].takenCredits, 0);
    });

    test('a bribe that names no mission shares with nothing and is charged in full each time', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 1000);
      await applied(customsBribe(pilot, { amountCredits: '300', controllingFactionId: '' }));
      await applied(customsBribe(pilot, { amountCredits: '300' }));
      assert.equal(await credits(pilot), 400);
      assert.deepEqual((await ledgerOf(pilot)).map((row) => row.chargedCredits), [300n, 300n]);
    });

    test('a claim is never refused for its age', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 1000);
      await applied(customsBribe(pilot, { paidAtMs: String(Date.now() - 30 * 24 * 3_600_000) }));
      assert.equal(await credits(pilot), 600);
    });

    test('a missing pilot is retryable; a bad proof or envelope is rejected and charges nothing', async () => {
      const ghost = await deliver(customsBribe({ id: randomUUID() }));
      assert.equal(ghost.status, PenaltyAckStatus.PENALTY_ACK_STATUS_RETRYABLE);

      const pilot = await newPilot();
      await setCredits(pilot, 1000);
      const invalid = PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF;
      const forged = customsBribe(pilot);
      forged.customsBribe.amountCredits = '1';
      const stranger = createPrivateKey({
        key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 9)]), format: 'der', type: 'pkcs8'
      });
      for (const [delivery, reason] of [
        [forged, invalid],
        [customsBribe(pilot, {}, { key: stranger }), invalid],
        [customsBribe(pilot, { amountCredits: '0' }), invalid],
        [customsBribe(pilot, { stationEntityId: randomBytes(15) }), invalid],
        [customsBribe(pilot, { pilotId: 'pilot-1' }), invalid],
        [customsBribe(pilot, {}, { envelope: { deliveryId: `CUSTOMS_BRIBE:${pilot.id}:00` } }), PenaltyRejectionReason.PENALTY_REJECTION_REASON_DELIVERY_ID_MISMATCH],
        [customsBribe(pilot, {}, { envelope: { kind: PenaltyKind.PENALTY_KIND_PATROL_FINE } }), PenaltyRejectionReason.PENALTY_REJECTION_REASON_KIND_PROOF_MISMATCH]
      ]) {
        const ack = await deliver(delivery);
        assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_REJECTED, delivery.deliveryId);
        assert.equal(ack.rejectionReason, reason, delivery.deliveryId);
      }
      assert.equal(await credits(pilot), 1000);
      assert.equal((await ledgerOf(pilot)).length, 0);
    });
  });

  // The table of eotha-contracts 1.57.0, "Customs bribes": the bribe claim and the mission's completion claim share one
  // charge of max(D, C). The mission pays 2500.
  describe('charged once with the completion claim', () => {
    test('a bribe claim, then the completion claim signing the same bribe: the completion claim charges nothing', async () => {
      const pilot = await newPilot();
      const active = await take(pilot);
      await setCredits(pilot, 1000);
      await applied(bribeFor(pilot, active, 400));
      assert.equal(await credits(pilot), 600);
      const response = await complete(pilot, claimFor(pilot, active, { bribePaidCredits: 400 }));
      assert.equal(response.statusCode, 200, response.body);
      const body = json(response);
      assert.equal(body.bribe_paid_credits, 400);
      assert.equal(body.bribe_charged_credits, 0);
      assert.equal(body.credits, 600 + 2500);
      assert.equal(await credits(pilot), 3100);
      // The run still settles as a bribed one.
      assert.equal(body.reputation_change, 19);
      assert.equal(body.clandestineBonusCredits, undefined);
      assert.deepEqual(await creditRows(pilot, 'MISSION_BRIBED'), [[2500, active.mission_id]]);
      assert.equal((await creditRows(pilot, 'CUSTOMS_BRIBE')).length, 1);
    });

    test('the completion claim, then the bribe claim: the bribe claim charges nothing', async () => {
      const pilot = await newPilot();
      const active = await take(pilot);
      await setCredits(pilot, 1000);
      const body = json(await complete(pilot, claimFor(pilot, active, { bribePaidCredits: 400 })));
      assert.equal(body.bribe_charged_credits, 400);
      assert.equal(body.credits, 1000 + 2500 - 400);
      assert.deepEqual(await creditRows(pilot, 'CUSTOMS_BRIBE'), [[-400, active.mission_id]]);
      const revision = await revisionOf(pilot);
      await applied(bribeFor(pilot, active, 400));
      assert.equal(await credits(pilot), 3100);
      const [row] = await ledgerOf(pilot);
      assert.deepEqual([row.amountCredits, row.chargedCredits, row.takenCredits], [400n, 0n, 0]);
      assert.equal(await revisionOf(pilot), revision + 1n, 'settled, so the engine is answered at a new revision');
    });

    test('two bribes over one mission, then the completion claim signing their sum', async () => {
      const pilot = await newPilot();
      const active = await take(pilot);
      await setCredits(pilot, 1000);
      await applied(bribeFor(pilot, active, 150));
      await applied(bribeFor(pilot, active, 250));
      assert.equal(await credits(pilot), 600);
      assert.deepEqual((await ledgerOf(pilot)).map((row) => row.chargedCredits), [150n, 250n]);
      const body = json(await complete(pilot, claimFor(pilot, active, { bribePaidCredits: 400 })));
      assert.equal(body.bribe_charged_credits, 0);
      assert.equal(await credits(pilot), 3100);
    });

    test('one of two bribes, the completion claim signing both, then the other: each charges only what it adds', async () => {
      const pilot = await newPilot();
      const active = await take(pilot);
      await setCredits(pilot, 1000);
      await applied(bribeFor(pilot, active, 150));
      const body = json(await complete(pilot, claimFor(pilot, active, { bribePaidCredits: 400 })));
      assert.equal(body.bribe_charged_credits, 250);
      assert.equal(await credits(pilot), 1000 - 150 + 2500 - 250);
      await applied(bribeFor(pilot, active, 250));
      assert.equal(await credits(pilot), 3100);
      assert.deepEqual((await ledgerOf(pilot)).map((row) => row.chargedCredits), [150n, 0n]);
    });

    test('a bribe claim whose completion claim is never relayed is still charged', async () => {
      const pilot = await newPilot();
      const active = await take(pilot);
      await setCredits(pilot, 1000);
      await applied(bribeFor(pilot, active, 400));
      assert.equal(await credits(pilot), 600);
      assert.equal(await app.prisma.completedMission.count({ where: { playerId: pilot.id } }), 0);
    });

    test('an older engine, which delivers no bribe claim: the completion claim charges it all, as before', async () => {
      const pilot = await newPilot();
      const active = await take(pilot);
      await setCredits(pilot, 1000);
      const body = json(await complete(pilot, claimFor(pilot, active, { bribePaidCredits: 400 })));
      assert.equal(body.bribe_charged_credits, 400);
      assert.equal(await credits(pilot), 3100);
      const done = await app.prisma.completedMission.findFirst({ where: { playerId: pilot.id } });
      assert.equal(done.bribePaidCredits, 400);
    });

    test('a shortfall on the bribe claim is not charged again by the completion claim', async () => {
      const pilot = await newPilot();
      const active = await take(pilot);
      await setCredits(pilot, 100);
      await applied(bribeFor(pilot, active, 400));
      assert.equal(await credits(pilot), 0);
      const body = json(await complete(pilot, claimFor(pilot, active, { bribePaidCredits: 400 })));
      assert.equal(body.bribe_charged_credits, 0);
      assert.equal(body.bribe_shortfall_credits, 300);
      assert.equal(await credits(pilot), 2500 - 300);
    });

    test('bribes are shared by mission and by pilot only', async () => {
      const [pilot, other] = [await newPilot(), await newPilot()];
      const active = await take(pilot);
      await setCredits(pilot, 1000);
      await setCredits(other, 1000);
      // Another pilot's claim naming the same mission id, and this pilot's for another mission, share nothing.
      await applied(customsBribe(other, { missionId: active.mission_id, amountCredits: '400' }));
      await applied(customsBribe(pilot, { missionId: randomUUID(), amountCredits: '100' }));
      const body = json(await complete(pilot, claimFor(pilot, active, { bribePaidCredits: 400 })));
      assert.equal(body.bribe_charged_credits, 400);
      assert.equal(await credits(pilot), 1000 - 100 + 2500 - 400);
      assert.equal(await credits(other), 600);
    });
  });
});

// What a delivered bribe charged and the balance did not cover comes out of its mission's pay. The mission pays 2500.
describe('the unpaid rest comes out of the mission reward', () => {
  const takenOf = async (pilot) => (await ledgerOf(pilot)).map((row) => row.takenCredits);
  const nonceOf = (delivery) => Buffer.from(delivery.customsBribe.nonce).toString('hex');
  // The pilot with a held mission and `balance` credits, after the engine delivered a bribe of `amount` for it.
  async function bribed(balance, amount) {
    const pilot = await newPilot();
    const active = await take(pilot);
    await setCredits(pilot, balance);
    const delivery = bribeFor(pilot, active, amount);
    await applied(delivery);
    return { pilot, active, delivery };
  }

  test('an empty wallet: the whole bribe comes out of the reward, once, and the ledgers add up', async () => {
    const { pilot, active, delivery } = await bribed(0, 400);
    const claim = claimFor(pilot, active, { bribePaidCredits: 400 });
    const body = json(await complete(pilot, claim));
    assert.equal(body.bribe_charged_credits, 0);
    assert.equal(body.bribe_shortfall_credits, 400);
    assert.equal(body.netCredits, 2500);
    assert.equal(body.credits, 2100);
    assert.deepEqual(await takenOf(pilot), [400]);
    assert.deepEqual(await creditRows(pilot, 'CUSTOMS_BRIBE'), [[-400, nonceOf(delivery)]]);
    assert.deepEqual(await creditRows(pilot, 'MISSION_BRIBED'), [[2500, active.mission_id]]);

    // Replays of the completion and of the bribe claim take nothing more.
    assert.equal((await complete(pilot, claim)).statusCode, 404);
    assert.equal((await deliver(delivery)).status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
    assert.equal(await credits(pilot), 2100);
    assert.deepEqual(await takenOf(pilot), [400]);
  });

  test('a bribe the wallet partly covered: only the rest comes out of the reward', async () => {
    const { pilot, active } = await bribed(150, 400);
    // A completion claim that signs no bribe settles the rest all the same.
    const body = json(await complete(pilot, claimFor(pilot, active)));
    assert.equal(body.bribe_shortfall_credits, 250);
    assert.equal(body.credits, 2250);
    assert.deepEqual(await takenOf(pilot), [400]);
  });

  test('a reward smaller than the rest: it takes the reward only, never the balance the pilot had', async () => {
    const { pilot, active } = await bribed(0, 4000);
    await setCredits(pilot, 50);
    const body = json(await complete(pilot, claimFor(pilot, active, { bribePaidCredits: 4000 })));
    assert.equal(body.bribe_shortfall_credits, 2500);
    assert.equal(body.credits, 50);
    assert.deepEqual(await takenOf(pilot), [2500]);
  });

  test('several bribes over one mission are drawn down oldest first', async () => {
    const { pilot, active } = await bribed(0, 1500);
    await applied(bribeFor(pilot, active, 1500));
    const body = json(await complete(pilot, claimFor(pilot, active, { bribePaidCredits: 3000 })));
    assert.equal(body.bribe_shortfall_credits, 2500);
    assert.equal(body.credits, 0);
    assert.deepEqual(await takenOf(pilot), [1500, 1000]);
  });

  // Balance before, bribe, balance after: the mission pays 2500.
  for (const [balance, amount, after] of [[1000, 400, 3100], [0, 400, 2100], [100, 4000, 0], [0, 2501, 0]]) {
    test(`a balance of ${balance} and a bribe of ${amount} end at ${after} in either delivery order`, async () => {
      const completionFirst = await newPilot();
      const bribeFirst = await newPilot();
      for (const pilot of [completionFirst, bribeFirst]) {
        const active = await take(pilot);
        await setCredits(pilot, balance);
        const claim = claimFor(pilot, active, { bribePaidCredits: amount });
        const steps = [async () => assert.equal((await complete(pilot, claim)).statusCode, 200), () => applied(bribeFor(pilot, active, amount))];
        if (pilot === bribeFirst) steps.reverse();
        for (const step of steps) await step();
        assert.equal(await credits(pilot), after);
        assert.equal((await complete(pilot, claim)).statusCode, 404); // completed, so no longer held
      }
    });
  }

  test('a completion claim the pilot cannot pay takes what there is and states it', async () => {
    const pilot = await newPilot();
    const active = await take(pilot);
    await setCredits(pilot, 100);
    const body = json(await complete(pilot, claimFor(pilot, active, { bribePaidCredits: 4000 })));
    assert.equal(body.bribe_paid_credits, 4000);
    assert.equal(body.bribe_charged_credits, 2600);
    assert.equal(body.credits, 0);
    assert.deepEqual(await creditRows(pilot, 'CUSTOMS_BRIBE'), [[-2600, active.mission_id]]);
  });

  test('a bribe claim delivered after the completion is charged from the balance', async () => {
    const pilot = await newPilot();
    const active = await take(pilot);
    await setCredits(pilot, 0);
    const claim = claimFor(pilot, active);
    const body = json(await complete(pilot, claim));
    assert.equal(body.bribe_shortfall_credits, undefined);
    const delivery = bribeFor(pilot, active, 3000);
    await applied(delivery);
    assert.equal(await credits(pilot), 0);
    assert.equal((await deliver(delivery)).status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
    assert.equal((await complete(pilot, claim)).statusCode, 404);
    assert.deepEqual(await takenOf(pilot), [2500]);
  });

  test('a bribe that names no mission is not taken from any reward', async () => {
    const pilot = await newPilot();
    const active = await take(pilot);
    await setCredits(pilot, 0);
    await applied(customsBribe(pilot, { missionId: '', amountCredits: '400' }));
    const body = json(await complete(pilot, claimFor(pilot, active)));
    assert.equal(body.bribe_shortfall_credits, undefined);
    assert.equal(body.credits, 2500);
    assert.deepEqual(await takenOf(pilot), [0]);
  });
});
