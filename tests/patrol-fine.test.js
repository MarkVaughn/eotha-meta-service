import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID, sign } from 'node:crypto';
import { app, closeApp, internalRtseHeaders, loginKey, newPilot, rtseKey, setCredits } from './helpers.js';
import {
  PatrolFineReason,
  PenaltyAckStatus,
  PenaltyDelivery,
  PenaltyDeliveryAck,
  PenaltyKind,
  PenaltyRejectionReason
} from '../src/lib/contracts/penalty.js';
import {
  canonicalPatrolFinePayload,
  claimFromProto,
  patrolFineClaimProblem,
  patrolFineDeliveryId,
  verifyPatrolFineClaim
} from '../src/lib/patrol-fine.js';
import { RIVAL_COLORS_POACHING_FINE, SENTINEL_ENCOUNTER_REPUTATION } from '../src/config/regulation.js';

before(async () => { await app.ready(); });
after(closeApp);

// The patrol-fine vector of eotha-contracts `testdata/penalty_delivery_vectors.json` (1.43.0), signed with the contracts'
// fixed test key (seed 0x07 x32): a 2700 credit POACHING_IN_RIVAL_COLORS fine by beta with a standing change of -10.
const VECTOR = Object.freeze({
  deliveryId: 'PATROL_FINE:pilot-1:abababababababababababababababab',
  proofHashHex: '3a6b9df9e4953149a3b6e359ed96a9967296170981d7c2d0cc3e7f54826b62a4',
  signingPayloadHex:
    '454f5448415f504154524f4c5f46494e455f56310700000070696c6f742d310f00000038383238333038323831666666666604000000626574618c0a000001000000f6fffffff9464230a1010000abababababababababababababababab',
  deliveryWireHex:
    '0a34504154524f4c5f46494e453a70696c6f742d313a6162616261626162616261626162616261626162616261626162616261626162100518879389829334728b010a0770696c6f742d31120f3838323833303832383166666666661a0462657461208c15280130f6ffffffffffffffff0138f98d898293344210abababababababababababababababab4a4018292ca9d8509310f914a12a14a4d857a4bb259a654f25affe9111a63a6f677c1da24d49bf2b30d2954d4f6bda893b1c46d761cfc466d7840060e4a0e6cfd202'
});
const vectorKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
  format: 'der',
  type: 'pkcs8'
});

// The engine's encoder, written out here rather than imported from src/lib/patrol-fine.js, so the verifier is checked
// against an independent implementation.
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const i32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n);
  return b;
};
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const str = (s) => Buffer.concat([u32(Buffer.byteLength(s)), Buffer.from(s, 'utf8')]);
const fineBytes = (c) => Buffer.concat([
  Buffer.from('EOTHA_PATROL_FINE_V1', 'ascii'), str(c.pilotId), str(c.systemH3), str(c.factionId), u32(c.fineCredits),
  u32(c.reason), i32(c.factionRepDelta), u64(c.issuedAtMs), Buffer.from(c.nonce)
]);
const raw = (response) => Buffer.isBuffer(response.rawPayload) ? response.rawPayload : Buffer.from(response.body, 'binary');

const POACHING = PatrolFineReason.PATROL_FINE_REASON_POACHING_IN_RIVAL_COLORS;
const REFUSED_LEAVE = PatrolFineReason.PATROL_FINE_REASON_REFUSED_LEAVE_ORDER;
const REFUSED_CHALLENGE = PatrolFineReason.PATROL_FINE_REASON_REFUSED_CHALLENGE;

/**
 * The PenaltyDelivery the engine would send for a patrol penalty on `pilot`, signed with `key`: a poacher's fine by
 * alpha with the encounter's standing loss unless `claim` overrides the signed fields. `envelope` overrides the
 * delivery's own.
 */
function patrolFine(pilot, claim = {}, { key = rtseKey, envelope = {} } = {}) {
  const source = {
    pilotId: pilot.id,
    systemH3: '8828308281fffff',
    factionId: 'alpha',
    fineCredits: RIVAL_COLORS_POACHING_FINE,
    reason: POACHING,
    factionRepDelta: SENTINEL_ENCOUNTER_REPUTATION,
    issuedAtMs: String(Date.now() - 1_000),
    nonce: randomBytes(16),
    ...claim
  };
  return PenaltyDelivery.create({
    deliveryId: `PATROL_FINE:${source.pilotId}:${Buffer.from(source.nonce).toString('hex')}`,
    kind: PenaltyKind.PENALTY_KIND_PATROL_FINE,
    emittedAtMs: source.issuedAtMs,
    patrolFine: { ...source, signature: sign(null, fineBytes(source), key) },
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

const setStanding = (pilot, factionId, standing) => app.prisma.playerReputation.upsert({
  where: { playerId_factionId: { playerId: pilot.id, factionId } },
  create: { playerId: pilot.id, factionId, standing },
  update: { standing }
});
const standingOf = async (pilot, factionId) =>
  (await app.prisma.playerReputation.findUnique({ where: { playerId_factionId: { playerId: pilot.id, factionId } } }))?.standing ?? 0;
const creditsOf = async (pilot) => (await app.prisma.player.findUnique({ where: { id: pilot.id } })).credits;
const revisionOf = async (pilot) => (await app.prisma.player.findUnique({ where: { id: pilot.id } })).authorityRevision;
const ledgerOf = (pilot) => app.prisma.patrolFineLedger.findMany({ where: { pilotId: pilot.id } });
const standingMilli = (projection, factionId) =>
  projection.factionEnforcement.find((entry) => entry.factionId === factionId)?.standingMilli;

describe('faction patrol fines', () => {
  describe('the claim', () => {
    test('reproduces the contract vector: wire bytes, signing payload, signature, delivery id and proof hash', () => {
      const wire = Buffer.from(VECTOR.deliveryWireHex, 'hex');
      const delivery = PenaltyDelivery.decode(wire);
      assert.equal(delivery.kind, PenaltyKind.PENALTY_KIND_PATROL_FINE);
      assert.equal(Buffer.from(PenaltyDelivery.encode(delivery).finish()).toString('hex'), VECTOR.deliveryWireHex);
      assert.equal(createHash('sha256').update(wire).digest('hex'), VECTOR.proofHashHex);

      const claim = claimFromProto(delivery.patrolFine);
      assert.deepEqual(
        [claim.pilotId, claim.systemH3, claim.factionId, claim.fineCredits, claim.reason, claim.factionRepDelta, claim.issuedAtMs],
        ['pilot-1', '8828308281fffff', 'beta', 2700, POACHING, -10, 1_791_811_012_345]
      );
      assert.equal(canonicalPatrolFinePayload(claim).toString('hex'), VECTOR.signingPayloadHex);
      assert.equal(fineBytes(delivery.patrolFine).toString('hex'), VECTOR.signingPayloadHex);
      assert.equal(patrolFineDeliveryId(claim), VECTOR.deliveryId);
      assert.equal(delivery.deliveryId, VECTOR.deliveryId);
      assert.equal(patrolFineClaimProblem(claim), null);
      const publicKey = createPublicKey(vectorKey);
      assert.equal(verifyPatrolFineClaim(claim, publicKey), true);

      // Every part the settlement acts on is signed.
      for (const change of [
        { pilotId: 'pilot-2' }, { systemH3: '8828308283fffff' }, { factionId: 'alpha' }, { fineCredits: 2701 },
        { reason: REFUSED_LEAVE }, { factionRepDelta: -9 }, { issuedAtMs: claim.issuedAtMs + 1 }, { nonce: Buffer.alloc(16, 0xac) }
      ]) {
        assert.equal(verifyPatrolFineClaim({ ...claim, ...change }, publicKey), false, Object.keys(change).join());
      }
      assert.equal(verifyPatrolFineClaim(claim, app.claimKey.key), false, 'another key');
      assert.equal(verifyPatrolFineClaim({ ...claim, nonce: Buffer.alloc(15) }, publicKey), false, 'never throws');
      assert.equal(verifyPatrolFineClaim({ ...claim, signature: Buffer.alloc(63) }, publicKey), false);
      assert.equal(verifyPatrolFineClaim(claim, null), false);
    });

    test('names what the contract forbids', () => {
      const claim = claimFromProto(PenaltyDelivery.decode(Buffer.from(VECTOR.deliveryWireHex, 'hex')).patrolFine);
      for (const change of [
        { nonce: Buffer.alloc(8) }, { systemH3: 'not-a-cell' }, { factionId: 'gamma' }, { factionId: 'independent' },
        { factionId: '' }, { factionRepDelta: 5 }, { fineCredits: 0 }, { fineCredits: 2 ** 31 },
        { reason: PatrolFineReason.PATROL_FINE_REASON_UNSPECIFIED }, { reason: 9 },
        // A standing-only reason carries no fine, and always a standing loss.
        { reason: REFUSED_LEAVE }, { reason: REFUSED_CHALLENGE, fineCredits: 0, factionRepDelta: 0 }
      ]) {
        assert.notEqual(patrolFineClaimProblem({ ...claim, ...change }), null, JSON.stringify(change));
      }
      // A poacher's fine may come without the standing loss, which another record of the encounter carried.
      assert.equal(patrolFineClaimProblem({ ...claim, factionRepDelta: 0 }), null);
      for (const reason of [REFUSED_LEAVE, REFUSED_CHALLENGE]) {
        assert.equal(patrolFineClaimProblem({ ...claim, reason, fineCredits: 0, factionRepDelta: -10 }), null, String(reason));
      }
    });
  });

  describe('settlement', () => {
    test('a poacher pays the fine and loses the standing, once per nonce', async () => {
      const pilot = await newPilot('PatrolPoacher');
      await setCredits(pilot, 5_000);
      await setStanding(pilot, 'alpha', 40);
      const delivery = patrolFine(pilot);

      const first = await deliver(delivery);
      assert.equal(first.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
      assert.equal(first.authorityRevision, '1');
      assert.equal(first.projection.authorityRevision, '1');
      assert.equal(standingMilli(first.projection, 'alpha'), 30_000);
      assert.equal(await creditsOf(pilot), 2_300);
      assert.equal(await standingOf(pilot, 'alpha'), 30);
      const [row] = await ledgerOf(pilot);
      assert.deepEqual(
        [row.factionId, row.reason, row.fineCredits, row.chargedCredits, row.reputationChange, row.authorityRevision],
        ['alpha', POACHING, 2_700, 2_700, -10, 1n]
      );
      const reputation = await app.prisma.reputationLedger.findMany({ where: { playerId: pilot.id, reason: 'PATROL_PENALTY' } });
      assert.deepEqual(reputation.map((entry) => [entry.factionId, entry.factionDelta]), [['alpha', -10]]);

      // Redelivery after a lost ack changes nothing.
      const replay = await deliver(delivery);
      assert.equal(replay.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
      assert.equal(replay.authorityRevision, '1');
      assert.equal(replay.projection.authorityRevision, '1');
      assert.equal(await creditsOf(pilot), 2_300);
      assert.equal(await standingOf(pilot, 'alpha'), 30);
      assert.equal(await revisionOf(pilot), 1n);
      assert.equal((await ledgerOf(pilot)).length, 1);
    });

    test('takes the fine up to the balance, never beyond it', async () => {
      const pilot = await newPilot('PatrolShort');
      await setCredits(pilot, 1_000);
      const ack = await deliver(patrolFine(pilot, { factionRepDelta: 0 }));
      assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
      assert.equal(await creditsOf(pilot), 0);
      const [row] = await ledgerOf(pilot);
      assert.equal(row.fineCredits, 2_700);
      assert.equal(row.chargedCredits, 1_000);

      // A pilot with nothing left pays nothing more and owes nothing.
      await deliver(patrolFine(pilot, { factionRepDelta: 0 }));
      assert.equal(await creditsOf(pilot), 0);
      assert.deepEqual((await ledgerOf(pilot)).map((r) => r.chargedCredits).sort(), [0, 1_000]);
    });

    test('a fine whose standing loss another record carried changes no standing', async () => {
      const pilot = await newPilot('PatrolNoStanding');
      await setCredits(pilot, 3_000);
      await setStanding(pilot, 'beta', 20);
      const ack = await deliver(patrolFine(pilot, { factionId: 'beta', factionRepDelta: 0 }));
      assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
      assert.equal(await creditsOf(pilot), 300);
      assert.equal(await standingOf(pilot, 'beta'), 20);
      assert.equal((await ledgerOf(pilot))[0].reputationChange, 0);
      assert.equal(await app.prisma.reputationLedger.count({ where: { playerId: pilot.id, reason: 'PATROL_PENALTY' } }), 0);
    });

    test('a pilot boarded without poaching, or refusing a challenge with no combat, loses standing only', async () => {
      for (const reason of [REFUSED_LEAVE, REFUSED_CHALLENGE]) {
        const pilot = await newPilot('PatrolStandingOnly');
        await setCredits(pilot, 5_000);
        const ack = await deliver(patrolFine(pilot, { reason, fineCredits: 0, factionId: 'beta' }));
        assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED, String(reason));
        assert.equal(await creditsOf(pilot), 5_000, String(reason));
        assert.equal(await standingOf(pilot, 'beta'), -10, String(reason));
        const [row] = await ledgerOf(pilot);
        assert.deepEqual([row.reason, row.fineCredits, row.chargedCredits, row.reputationChange], [reason, 0, 0, -10]);
      }
    });

    test('refuses one for a pilot who does not exist for good', async () => {
      const ack = await deliver(patrolFine({ id: randomUUID() }));
      assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_REJECTED);
    });
  });

  describe('refusals', () => {
    test('rejects a forged, malformed, future or mislabeled delivery and changes nothing', async () => {
      const pilot = await newPilot('PatrolRefused');
      await setCredits(pilot, 5_000);
      const invalid = PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF;
      const cases = [
        [patrolFine(pilot, {}, { key: loginKey }), invalid],
        [patrolFine(pilot, { factionId: 'gamma' }), invalid],
        [patrolFine(pilot, { fineCredits: 0 }), invalid],
        [patrolFine(pilot, { reason: REFUSED_LEAVE }), invalid],
        [patrolFine(pilot, { reason: REFUSED_CHALLENGE, fineCredits: 0, factionRepDelta: 0 }), invalid],
        [patrolFine(pilot, { factionRepDelta: 10 }), invalid],
        [patrolFine(pilot, { reason: PatrolFineReason.PATROL_FINE_REASON_UNSPECIFIED }), invalid],
        [patrolFine(pilot, { reason: 9 }), invalid],
        [patrolFine(pilot, { systemH3: '8828308281FFFFF' }), invalid],
        [patrolFine(pilot, { issuedAtMs: String(Date.now() + 5 * 60_000) }), invalid],
        [patrolFine(pilot, { nonce: randomBytes(15) }), invalid],
        [patrolFine({ id: 'not-a-uuid' }), invalid],
        [patrolFine(pilot, {}, { envelope: { deliveryId: `PATROL_FINE:${pilot.id}:00` } }), PenaltyRejectionReason.PENALTY_REJECTION_REASON_DELIVERY_ID_MISMATCH],
        [patrolFine(pilot, {}, { envelope: { kind: PenaltyKind.PENALTY_KIND_CARGO_LOSS } }), PenaltyRejectionReason.PENALTY_REJECTION_REASON_KIND_PROOF_MISMATCH]
      ];
      for (const [delivery, reason] of cases) {
        const ack = await deliver(delivery);
        assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_REJECTED, delivery.deliveryId);
        assert.equal(ack.rejectionReason, reason, delivery.deliveryId);
      }
      assert.equal(await creditsOf(pilot), 5_000);
      assert.equal(await standingOf(pilot, 'alpha'), 0);
      assert.equal((await ledgerOf(pilot)).length, 0);
      assert.equal(await revisionOf(pilot), 0n);
    });
  });
});
