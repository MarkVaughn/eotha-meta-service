import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID, sign } from 'node:crypto';
import { app, call, closeApp, internalRtseHeaders, json, loginKey, newPilot, rtseKey } from './helpers.js';
import {
  CargoLossCause,
  PenaltyAckStatus,
  PenaltyDelivery,
  PenaltyDeliveryAck,
  PenaltyKind,
  PenaltyRejectionReason
} from '../src/lib/contracts/penalty.js';
import {
  CARGO_LOSS_HOLD,
  canonicalCargoLossPayload,
  cargoLossClaimProblem,
  cargoLossDeliveryId,
  claimFromProto,
  takeLots,
  verifyCargoLossClaim
} from '../src/lib/cargo-loss.js';

before(async () => { await app.ready(); });
after(closeApp);

// The cargo-loss vector of eotha-contracts `testdata/penalty_delivery_vectors.json` (1.39.0), signed with the
// contracts' fixed test key (seed 0x07 x32).
const VECTOR = Object.freeze({
  deliveryId: 'CARGO_LOSS:pilot-1:abababababababababababababababab',
  proofHashHex: '56a4b204930fcf7f8379f0ad85a53ceba7a6cb06eefaa84c934d959c41b0c930',
  signingPayloadHex:
    '454f5448415f434152474f5f4c4f53535f56310700000070696c6f742d31111111111111111111111111111111112222222222222222222222222222222208000000000000000100000007000000464552524954455802000001000000802500000f000000383832383330383238316666666666040000006265746110000000444f4d45535449435f4f525f465245450200000007000000464552524954452c01000001000000802500000f000000383832383330383238316666666666040000006265746110000000444f4d45535449435f4f525f4652454508000000544954414e49554dd430000004000000401f00000f0000003838323833303832383366666666660b000000696e646570656e64656e7412000000554e4c4943454e5345445f504f41434845440200000033333333333333333333333333333333f9464230a1010000abababababababababababababababab',
  deliveryWireHex:
    '0a33434152474f5f4c4f53533a70696c6f742d313a6162616261626162616261626162616261626162616261626162616261626162100418f98d898293346adc020a0770696c6f742d311210111111111111111111111111111111111a102222222222222222222222222222222220082a3a0a074645525249544510d804180120804b2a0f3838323833303832383166666666663204626574613a10444f4d45535449435f4f525f46524545323a0a074645525249544510ac02180120804b2a0f3838323833303832383166666666663204626574613a10444f4d45535449435f4f525f4652454532440a08544954414e49554d10d461180420c03e2a0f383832383330383238336666666666320b696e646570656e64656e743a12554e4c4943454e5345445f504f4143484544380242103333333333333333333333333333333348f98d898293345210abababababababababababababababab5a406241a5b4276d5512b9002dbe381e5af2811d010c7f58532e80177a5dbe89a2bf6c7722e84b896c098f58d8aaa3e12fb1e82ad1a95602ab0fd20f825ac3905200'
});
const vectorKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
  format: 'der',
  type: 'pkcs8'
});

// The engine's encoder, written out here rather than imported from src/lib/cargo-loss.js, so the verifier is checked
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
const id = (uuid) => Buffer.from(uuid.replaceAll('-', ''), 'hex');
const lotBytes = (lots) => [
  u32(lots.length),
  ...lots.flatMap((lot) => [
    str(lot.resourceType), u32(lot.unitsMilli), u32(lot.grade), u32(lot.purityBp),
    str(lot.originSystemH3), str(lot.originFactionId), str(lot.customsStatus)
  ])
];
const lossBytes = (c) => Buffer.concat([
  Buffer.from('EOTHA_CARGO_LOSS_V1', 'ascii'), str(c.pilotId), c.leaseId, c.sessionId, u64(c.seq),
  ...lotBytes(c.remaining), ...lotBytes(c.lotsTaken), u32(c.cause), c.causeId, u64(c.occurredAtMs), c.nonce
]);
const raw = (response) => Buffer.isBuffer(response.rawPayload) ? response.rawPayload : Buffer.from(response.body, 'binary');

const ORE = { resourceType: 'TITANIUM', unitsMilli: 12500, grade: 4, purityBp: 8000 };
const ROCK = { resourceType: 'FERRITE', unitsMilli: 900, grade: 1, purityBp: 9600 };
const BETA_FREE = { originSystemH3: '8828308281fffff', originFactionId: 'beta', customsStatus: 'DOMESTIC_OR_FREE' };
const protoLot = (lot) => ({ purityBp: 0, originSystemH3: '', originFactionId: '', customsStatus: '', ...lot });
const stored = (lot) => ({
  resource_type: lot.resourceType, units_milli: lot.unitsMilli, grade: lot.grade, purity_bp: lot.purityBp ?? 0,
  ...(lot.originSystemH3 ? { origin_system_h3: lot.originSystemH3 } : {}),
  ...(lot.originFactionId ? { origin_faction_id: lot.originFactionId } : {}),
  ...(lot.customsStatus ? { customs_status: lot.customsStatus } : {})
});

/**
 * The PenaltyDelivery the engine would send for a cargo loss of `pilot` at (`leaseId`, `sessionId`, `seq`), signed with
 * `key`. `claim` overrides the signed fields; `envelope` overrides the delivery's own.
 */
function cargoLoss(pilot, { leaseId, sessionId, seq, remaining = [], lotsTaken = [ORE], ...claim }, { key = rtseKey, envelope = {} } = {}) {
  const source = {
    pilotId: pilot.id,
    leaseId: id(leaseId),
    sessionId: id(sessionId),
    seq: String(seq),
    remaining: remaining.map(protoLot),
    lotsTaken: lotsTaken.map(protoLot),
    cause: CargoLossCause.CARGO_LOSS_CAUSE_PIRATE_SURRENDER,
    causeId: randomBytes(16),
    occurredAtMs: String(Date.now()),
    nonce: randomBytes(16),
    ...claim
  };
  return PenaltyDelivery.create({
    deliveryId: `CARGO_LOSS:${source.pilotId}:${source.nonce.toString('hex')}`,
    kind: PenaltyKind.PENALTY_KIND_CARGO_LOSS,
    emittedAtMs: source.occurredAtMs,
    cargoLoss: { ...source, signature: sign(null, lossBytes(source), key) },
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

/** A manifest the engine would sign for `pilot`, relayed by its client. */
function relay(pilot, leaseId, sessionId, seq, lots) {
  const manifest = { pilotId: pilot.id, leaseId, sessionId, seq, lots: lots.map(protoLot), issuedAtMs: Date.now() };
  const bytes = Buffer.concat([
    Buffer.from('EOTHA_CARGO_MANIFEST_V2', 'ascii'), str(manifest.pilotId), id(leaseId), id(sessionId), u64(seq),
    ...lotBytes(manifest.lots), u64(manifest.issuedAtMs)
  ]);
  return call(pilot, 'POST', '/game/cargo/manifest', { manifest: { ...manifest, signature: sign(null, bytes, rtseKey).toString('base64') } });
}

const lease = async (pilot) => {
  const res = await call(pilot, 'POST', '/game/cargo/lease');
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
};
const hold = async (pilot) => json(await call(pilot, 'GET', '/game/cargo'));
const ledgerOf = (pilot) => app.prisma.cargoLossLedger.findMany({ where: { pilotId: pilot.id } });
const revisionOf = async (pilot) => (await app.prisma.player.findUnique({ where: { id: pilot.id } })).authorityRevision;

describe('engine-delivered cargo losses', () => {
  describe('the claim', () => {
    test('reproduces the contract vector: wire bytes, signing payload, signature, delivery id and proof hash', () => {
      const wire = Buffer.from(VECTOR.deliveryWireHex, 'hex');
      const delivery = PenaltyDelivery.decode(wire);
      assert.equal(delivery.kind, PenaltyKind.PENALTY_KIND_CARGO_LOSS);
      assert.equal(Buffer.from(PenaltyDelivery.encode(delivery).finish()).toString('hex'), VECTOR.deliveryWireHex);
      assert.equal(createHash('sha256').update(wire).digest('hex'), VECTOR.proofHashHex);

      const claim = claimFromProto(delivery.cargoLoss);
      assert.equal(canonicalCargoLossPayload(claim).toString('hex'), VECTOR.signingPayloadHex);
      assert.equal(lossBytes(delivery.cargoLoss).toString('hex'), VECTOR.signingPayloadHex);
      assert.equal(cargoLossDeliveryId(claim), VECTOR.deliveryId);
      assert.equal(delivery.deliveryId, VECTOR.deliveryId);
      assert.equal(cargoLossClaimProblem(claim), null);
      const publicKey = createPublicKey(vectorKey);
      assert.equal(verifyCargoLossClaim(claim, publicKey), true);

      // Each part the settlement acts on is signed.
      for (const change of [
        { leaseId: Buffer.alloc(16, 0x12) }, { sessionId: Buffer.alloc(16, 0x23) }, { seq: '9' }, { remaining: [] },
        { lotsTaken: claim.lotsTaken.slice(1) }, { cause: CargoLossCause.CARGO_LOSS_CAUSE_PIRATE_SURRENDER },
        { causeId: Buffer.alloc(16, 0x34) }, { occurredAtMs: claim.occurredAtMs + 1 }, { pilotId: 'pilot-2' },
        { nonce: Buffer.alloc(16, 0xac) }
      ]) {
        assert.equal(verifyCargoLossClaim({ ...claim, ...change }, publicKey), false, Object.keys(change).join());
      }
      assert.equal(verifyCargoLossClaim(claim, app.claimKey.key), false, 'another key');
      assert.equal(verifyCargoLossClaim({ ...claim, leaseId: Buffer.alloc(15) }, publicKey), false, 'never throws');
      assert.equal(verifyCargoLossClaim(claim, null), false);
    });

    test('names what the contract forbids: short ids, an unspecified or unknown cause, nothing taken', () => {
      const claim = claimFromProto(PenaltyDelivery.decode(Buffer.from(VECTOR.deliveryWireHex, 'hex')).cargoLoss);
      for (const change of [
        { leaseId: Buffer.alloc(15) }, { sessionId: Buffer.alloc(17) }, { causeId: Buffer.alloc(0) }, { nonce: Buffer.alloc(8) },
        { cause: CargoLossCause.CARGO_LOSS_CAUSE_UNSPECIFIED }, { cause: 9 }, { lotsTaken: [] }
      ]) {
        assert.notEqual(cargoLossClaimProblem({ ...claim, ...change }), null, Object.keys(change).join());
      }
      // Every known cause, a patrol's confiscation (1.43.0) included, is settled.
      for (const cause of [1, 2, 3, CargoLossCause.CARGO_LOSS_CAUSE_PATROL_CONFISCATION]) {
        assert.equal(cargoLossClaimProblem({ ...claim, cause }), null, String(cause));
      }
      // Everything taken leaves an empty hold, which is valid.
      assert.equal(cargoLossClaimProblem({ ...claim, remaining: [] }), null);
    });
  });

  describe('taking lots out of a hold', () => {
    test('takes from the lots that match grade, purity and provenance first, then the others, in stored order', () => {
      const beta = stored({ ...ORE, ...BETA_FREE });
      const plain = stored({ ...ORE, unitsMilli: 5000 });
      const hold = [stored(ROCK), beta, plain];
      const taken = takeLots(hold, [stored({ ...ORE, unitsMilli: 6000 })]);
      // The plain lot matches exactly and is emptied (and dropped) first; the rest comes from the beta lot.
      assert.deepEqual(taken, [stored(ROCK), { ...beta, units_milli: 11_500 }]);
      assert.deepEqual(hold, [stored(ROCK), beta, plain], 'the stored hold is not changed');
    });

    test('never takes more than there is, nor another resource, and keeps a lot it did not empty', () => {
      const hold = [stored(ROCK), stored(ORE)];
      assert.deepEqual(takeLots(hold, [stored({ ...ORE, unitsMilli: 99_999 })]), [stored(ROCK)]);
      assert.deepEqual(takeLots(hold, [stored({ ...ROCK, resourceType: 'NICKEL' })]), hold);
      assert.deepEqual(takeLots(hold, [stored({ ...ROCK, unitsMilli: 400 }), stored({ ...ROCK, unitsMilli: 400 })]),
        [{ ...stored(ROCK), units_milli: 100 }, stored(ORE)]);
      assert.deepEqual(takeLots([], [stored(ORE)]), []);
    });
  });

  describe('settlement', () => {
    test('stores the post-loss hold when the claim passes the fencing rule, once per nonce', async () => {
      const pilot = await newPilot('CargoLossStored');
      const { lease_id: leaseId } = (await lease(pilot)).cargo;
      const sessionId = randomUUID();
      // The session loaded an empty hold and its first record is the loss, which the client never relays.
      const delivery = cargoLoss(pilot, { leaseId, sessionId, seq: 1, remaining: [ROCK], lotsTaken: [ORE] });
      const first = await deliver(delivery);
      assert.equal(first.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
      assert.equal(first.authorityRevision, '1');
      assert.equal(first.enginesOfflineUntilMs, '0');
      assert.deepEqual((await hold(pilot)).lots, [stored(ROCK)]);
      const [row] = await ledgerOf(pilot);
      assert.equal(row.holdOutcome, CARGO_LOSS_HOLD.STORED);
      assert.equal(row.leaseId, leaseId);
      assert.equal(row.authorityRevision, 1n);
      assert.deepEqual(row.lotsTaken, [stored(ORE)]);

      // The forced manifest the client relays later is of the same lineage and changes nothing.
      assert.deepEqual(json(await relay(pilot, leaseId, sessionId, 1, [ROCK])), { applied: false });
      // Redelivery after a lost ack.
      const replay = await deliver(delivery);
      assert.equal(replay.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
      assert.equal(replay.authorityRevision, '1');
      assert.equal(replay.projection.authorityRevision, '1');
      assert.equal(await revisionOf(pilot), 1n);
      assert.equal((await ledgerOf(pilot)).length, 1);
    });

    test('changes nothing when the client relayed the post-loss manifest first, and still raises the revision', async () => {
      const pilot = await newPilot('CargoLossLineage');
      const { lease_id: leaseId } = (await lease(pilot)).cargo;
      const sessionId = randomUUID();
      assert.equal((await relay(pilot, leaseId, sessionId, 1, [ORE, ROCK])).statusCode, 200);
      assert.deepEqual(json(await relay(pilot, leaseId, sessionId, 2, [ROCK])), { applied: true });

      const ack = await deliver(cargoLoss(pilot, { leaseId, sessionId, seq: 2, remaining: [ROCK], lotsTaken: [ORE] }));
      assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
      assert.deepEqual(await hold(pilot), { lease_id: leaseId, generation: 1, lots: [stored(ROCK)], used_m3: 0.9 });
      const [row] = await ledgerOf(pilot);
      assert.equal(row.holdOutcome, CARGO_LOSS_HOLD.IN_LINEAGE);
      assert.equal(await revisionOf(pilot), 1n);
    });

    test('takes the cargo out of a hold leased again after the loss, under a lease that fences the old ones', async () => {
      const pilot = await newPilot('CargoLossFenced');
      const first = (await lease(pilot)).cargo;
      const sessionId = randomUUID();
      assert.equal((await relay(pilot, first.lease_id, sessionId, 1, [ORE, ROCK])).statusCode, 200);

      // Pirates take the ore. The client withholds the forced manifest and leases again, loading the ore.
      const { token, cargo: second } = await lease(pilot);
      assert.deepEqual(second.lots, [stored(ORE), stored(ROCK)]);
      const ack = await deliver(cargoLoss(pilot, {
        leaseId: first.lease_id, sessionId, seq: 2, remaining: [ROCK], lotsTaken: [ORE],
        cause: CargoLossCause.CARGO_LOSS_CAUSE_PIRATE_BOARDING
      }));
      assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);

      const after = await hold(pilot);
      assert.equal(after.generation, 3);
      assert.deepEqual(after.lots, [stored(ROCK)]);
      const [row] = await ledgerOf(pilot);
      assert.equal(row.holdOutcome, CARGO_LOSS_HOLD.TAKEN);
      assert.equal(row.leaseId, after.lease_id);
      assert.equal(row.claimLeaseId, first.lease_id);
      assert.equal(row.cause, CargoLossCause.CARGO_LOSS_CAUSE_PIRATE_BOARDING);

      // The session that loaded the ore cannot write it back, and its token is no longer admitted.
      const writeBack = await relay(pilot, second.lease_id, randomUUID(), 1, [ORE, ROCK]);
      assert.equal(writeBack.statusCode, 409);
      assert.equal(json(writeBack).code, 'cargo_superseded');
      assert.deepEqual((await hold(pilot)).lots, [stored(ROCK)]);
      assert.ok(app.jwt.verify(token).authority_revision < Number(await revisionOf(pilot)), 'the lease token is stale');
      // The next lease starts from the hold without the ore.
      assert.deepEqual((await lease(pilot)).cargo.lots, [stored(ROCK)]);
    });

    test('takes from the current hold when another session wrote to the lease, even when nothing is left to take', async () => {
      const pilot = await newPilot('CargoLossOtherSession');
      const { lease_id: leaseId } = (await lease(pilot)).cargo;
      assert.equal((await relay(pilot, leaseId, randomUUID(), 1, [ROCK])).statusCode, 200);

      const ack = await deliver(cargoLoss(pilot, { leaseId, sessionId: randomUUID(), seq: 4, remaining: [], lotsTaken: [ORE] }));
      assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
      const after = await hold(pilot);
      assert.equal(after.generation, 2, 'a new lease fences the session that loaded the cargo');
      assert.deepEqual(after.lots, [stored(ROCK)]);
      assert.equal((await ledgerOf(pilot))[0].holdOutcome, CARGO_LOSS_HOLD.TAKEN);
    });

    test('takes cargo once per encounter or fight, whatever the nonce', async () => {
      const pilot = await newPilot('CargoLossCause');
      const first = (await lease(pilot)).cargo;
      const sessionId = randomUUID();
      assert.equal((await relay(pilot, first.lease_id, sessionId, 1, [ORE, ROCK])).statusCode, 200);
      await lease(pilot);
      const causeId = randomBytes(16);
      const settled = await deliver(cargoLoss(pilot, { leaseId: first.lease_id, sessionId, seq: 2, remaining: [ROCK], lotsTaken: [ORE], causeId }));
      assert.equal(settled.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);

      // The same fight signed again with a fresh nonce, as an engine restarted after a crash would.
      const again = await deliver(cargoLoss(pilot, {
        leaseId: first.lease_id, sessionId, seq: 2, remaining: [], lotsTaken: [ROCK], causeId,
        cause: CargoLossCause.CARGO_LOSS_CAUSE_COMBAT_DEFEAT
      }));
      assert.equal(again.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
      assert.equal(again.authorityRevision, settled.authorityRevision);
      assert.deepEqual((await hold(pilot)).lots, [stored(ROCK)]);
      assert.equal((await ledgerOf(pilot)).length, 1);
    });

    test('settles a faction patrol\'s confiscation of poached ore (1.43.0) once per order', async () => {
      const pilot = await newPilot('CargoLossPatrol');
      const { lease_id: leaseId } = (await lease(pilot)).cargo;
      const sessionId = randomUUID();
      const poached = { ...ORE, originSystemH3: '8828308281fffff', originFactionId: 'alpha', customsStatus: 'UNLICENSED_POACHED' };
      assert.equal((await relay(pilot, leaseId, sessionId, 1, [poached, ROCK])).statusCode, 200);

      const orderId = randomBytes(16);
      const cause = CargoLossCause.CARGO_LOSS_CAUSE_PATROL_CONFISCATION;
      const ack = await deliver(cargoLoss(pilot, { leaseId, sessionId, seq: 2, remaining: [ROCK], lotsTaken: [poached], cause, causeId: orderId }));
      assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
      assert.deepEqual((await hold(pilot)).lots, [stored(ROCK)]);
      const [row] = await ledgerOf(pilot);
      assert.equal(row.cause, cause);
      assert.deepEqual(row.lotsTaken, [stored(poached)]);

      // The same order's confiscation signed again (an ESCAPED after a restart, say) takes nothing more.
      const again = await deliver(cargoLoss(pilot, { leaseId, sessionId, seq: 3, remaining: [], lotsTaken: [ROCK], cause, causeId: orderId }));
      assert.equal(again.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
      assert.deepEqual((await hold(pilot)).lots, [stored(ROCK)]);
    });

    test('changes no hold for a pilot with no lease', async () => {
      const pilot = await newPilot('CargoLossNoLease');
      const ack = await deliver(cargoLoss(pilot, { leaseId: randomUUID(), sessionId: randomUUID(), seq: 1 }));
      assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
      assert.equal(await app.prisma.cargoLease.count({ where: { playerId: pilot.id } }), 0);
      const [row] = await ledgerOf(pilot);
      assert.equal(row.holdOutcome, CARGO_LOSS_HOLD.NO_HOLD);
      assert.equal(row.leaseId, null);
    });

    test('refuses one for a pilot who does not exist for good', async () => {
      const ack = await deliver(cargoLoss({ id: randomUUID() }, { leaseId: randomUUID(), sessionId: randomUUID(), seq: 1 }));
      assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_REJECTED);
    });
  });

  describe('refusals', () => {
    test('rejects a forged, malformed or mislabeled delivery and changes nothing', async () => {
      const pilot = await newPilot('CargoLossRefused');
      const { lease_id: leaseId } = (await lease(pilot)).cargo;
      assert.equal((await relay(pilot, leaseId, randomUUID(), 1, [ORE])).statusCode, 200);
      const at = { leaseId, sessionId: randomUUID(), seq: 1 };
      const cases = [
        [cargoLoss(pilot, at, { key: loginKey }), PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF],
        [cargoLoss(pilot, { ...at, lotsTaken: [] }), PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF],
        [cargoLoss(pilot, { ...at, cause: CargoLossCause.CARGO_LOSS_CAUSE_UNSPECIFIED }), PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF],
        [cargoLoss(pilot, { ...at, causeId: randomBytes(15) }), PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF],
        [cargoLoss({ id: 'not-a-uuid' }, at), PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF],
        [cargoLoss(pilot, at, { envelope: { deliveryId: `CARGO_LOSS:${pilot.id}:00` } }), PenaltyRejectionReason.PENALTY_REJECTION_REASON_DELIVERY_ID_MISMATCH],
        [cargoLoss(pilot, at, { envelope: { kind: PenaltyKind.PENALTY_KIND_MINING_VIOLATION } }), PenaltyRejectionReason.PENALTY_REJECTION_REASON_KIND_PROOF_MISMATCH]
      ];
      for (const [delivery, reason] of cases) {
        const ack = await deliver(delivery);
        assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_REJECTED, delivery.deliveryId);
        assert.equal(ack.rejectionReason, reason, delivery.deliveryId);
      }
      assert.deepEqual((await hold(pilot)).lots, [stored(ORE)]);
      assert.equal((await ledgerOf(pilot)).length, 0);
      assert.equal(await revisionOf(pilot), 0n);
    });
  });
});
