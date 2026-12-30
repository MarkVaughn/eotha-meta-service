import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import {
  PASSWORD, app, attestationHeaders, call, closeApp, dockedReceipt, internalRtseHeaders, json, loginKey, newPilot, rtseKey,
  setCredits
} from './helpers.js';
import {
  PenaltyAckStatus,
  PenaltyDelivery,
  PenaltyDeliveryAck,
  PenaltyKind,
  PenaltyRejectionReason
} from '../src/lib/contracts/penalty.js';
import {
  canonicalHarvesterWearPayload,
  claimFromProto,
  harvesterWearClaimProblem,
  harvesterWearDeliveryId,
  verifyHarvesterWearClaim
} from '../src/lib/harvester-wear.js';
import { computeShipAttributes } from '../src/config/components.js';
import { lockPilot, reissueToken } from '../src/lib/ship.js';

before(async () => { await app.ready(); });
after(closeApp);

// The harvester-wear vector of eotha-contracts `testdata/penalty_delivery_vectors.json` (1.56.0), signed with the
// contracts' fixed test key (seed 0x07 x32): 5 percent of wear.
const VECTOR = Object.freeze({
  deliveryId: 'HARVESTER_WEAR:pilot-1:abababababababababababababababab',
  proofHashHex: '6b957583e4e591476e99c5dee8a08d9b63b2e64e342977132e5939ac12e6fdcc',
  signingPayloadHex:
    '454f5448415f4841525645535445525f574541525f56310700000070696c6f742d3105000000f9464230a1010000abababababababababababababababab',
  deliveryWireHex:
    '0a374841525645535445525f574541523a70696c6f742d313a6162616261626162616261626162616261626162616261626162616261626162100618f98d898293347a660a0770696c6f742d31100518f98d898293342210abababababababababababababababab2a403c771175005286d937bba6e3fa6d47b9c855bcb36f1535a04e211c0a52d352a2dff687c77c2bb29b460704b242010a64f21e87e184eddffd606064789a04d204'
});
const vectorKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
  format: 'der',
  type: 'pkcs8'
});

// The engine's encoder, written out here rather than imported from src/lib/harvester-wear.js, so the verifier is
// checked against an independent implementation.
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
const wearBytes = (c) => Buffer.concat([
  Buffer.from('EOTHA_HARVESTER_WEAR_V1', 'ascii'), u32(Buffer.byteLength(c.pilotId)), Buffer.from(c.pilotId, 'utf8'),
  u32(c.wearPct), u64(c.issuedAtMs), Buffer.from(c.nonce)
]);
const raw = (response) => Buffer.isBuffer(response.rawPayload) ? response.rawPayload : Buffer.from(response.body, 'binary');

/**
 * The PenaltyDelivery the engine would send for `wearPct` of harvester wear on `pilot`, signed with `key`. `claim`
 * overrides the signed fields, `envelope` the delivery's own.
 */
function harvesterWear(pilot, claim = {}, { key = rtseKey, envelope = {} } = {}) {
  const source = { pilotId: pilot.id, wearPct: 5, issuedAtMs: String(Date.now() - 1_000), nonce: randomBytes(16), ...claim };
  return PenaltyDelivery.create({
    deliveryId: `HARVESTER_WEAR:${source.pilotId}:${Buffer.from(source.nonce).toString('hex')}`,
    kind: PenaltyKind.PENALTY_KIND_HARVESTER_WEAR,
    emittedAtMs: source.issuedAtMs,
    harvesterWear: { ...source, signature: sign(null, wearBytes(source), key) },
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

const loadout = async (pilot) => json(await call(pilot, 'GET', '/ship/loadout'));
const healthOf = async (pilot) =>
  Object.fromEntries((await loadout(pilot)).components.map((c) => [c.type, c.healthPct]));
const revisionOf = async (pilot) => (await app.prisma.player.findUnique({ where: { id: pilot.id } })).authorityRevision;
const ledgerOf = (pilot) => app.prisma.harvesterWearLedger.findMany({ where: { pilotId: pilot.id }, orderBy: { createdAt: 'asc' } });
const repair = (pilot, extra = {}) => call(pilot, 'POST', '/ship/repair', { dockedReceipt: dockedReceipt(pilot), ...extra });
const claimsOf = (token) => app.jwt.verify(token);
const logIn = async (pilot) => {
  const response = await app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: attestationHeaders,
    payload: { email: pilot.email, password: PASSWORD, deviceId: 'login-test-device-id' }
  });
  assert.equal(response.statusCode, 200, response.body);
  return json(response).token;
};

describe('harvester wear', () => {
  test('reproduces the contract vector: wire bytes, signing payload, signature, delivery id and proof hash', () => {
    const wire = Buffer.from(VECTOR.deliveryWireHex, 'hex');
    const delivery = PenaltyDelivery.decode(wire);
    assert.equal(delivery.kind, PenaltyKind.PENALTY_KIND_HARVESTER_WEAR);
    assert.equal(Buffer.from(PenaltyDelivery.encode(delivery).finish()).toString('hex'), VECTOR.deliveryWireHex);
    assert.equal(createHash('sha256').update(wire).digest('hex'), VECTOR.proofHashHex);

    const claim = claimFromProto(delivery.harvesterWear);
    assert.deepEqual([claim.pilotId, claim.wearPct], ['pilot-1', 5]);
    assert.equal(canonicalHarvesterWearPayload(claim).toString('hex'), VECTOR.signingPayloadHex);
    assert.equal(wearBytes(delivery.harvesterWear).toString('hex'), VECTOR.signingPayloadHex);
    assert.equal(harvesterWearDeliveryId(claim), VECTOR.deliveryId);
    assert.equal(harvesterWearClaimProblem(claim), null);
    const publicKey = createPublicKey(vectorKey);
    assert.equal(verifyHarvesterWearClaim(claim, publicKey), true);

    for (const change of [{ pilotId: 'pilot-2' }, { wearPct: 6 }, { issuedAtMs: claim.issuedAtMs + 1 }, { nonce: Buffer.alloc(16, 0xac) }]) {
      assert.equal(verifyHarvesterWearClaim({ ...claim, ...change }, publicKey), false, Object.keys(change).join());
    }
    assert.equal(verifyHarvesterWearClaim({ ...claim, nonce: Buffer.alloc(15) }, publicKey), false, 'never throws');
    assert.equal(verifyHarvesterWearClaim(claim, null), false);
    for (const change of [{ wearPct: 0 }, { wearPct: 2 ** 31 }, { nonce: Buffer.alloc(8) }]) {
      assert.notEqual(harvesterWearClaimProblem({ ...claim, ...change }), null, JSON.stringify(change));
    }
  });

  test('takes the wear off the harvester once per nonce and raises the authority revision', async () => {
    const pilot = await newPilot('Wear');
    await loadout(pilot);
    const delivery = harvesterWear(pilot, { wearPct: 25 });

    const first = await deliver(delivery);
    assert.equal(first.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
    assert.equal(first.authorityRevision, '1');
    assert.equal(first.projection.authorityRevision, '1');

    const again = await deliver(delivery);
    assert.equal(again.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
    assert.equal(again.authorityRevision, '1');

    const health = await healthOf(pilot);
    assert.equal(health.HARVESTER, 75);
    assert.equal(health.HULL, 100);
    assert.equal(await revisionOf(pilot), 1n);
    const rows = await ledgerOf(pilot);
    assert.deepEqual(rows.map((r) => [r.wearPct, r.healthBefore, r.healthAfter, r.authorityRevision]), [[25, 100, 75, 1n]]);
  });

  test('applies concurrent copies of one claim once', async () => {
    const pilot = await newPilot('WearRace');
    const delivery = harvesterWear(pilot, { wearPct: 10 });
    const acks = await Promise.all([deliver(delivery), deliver(delivery), deliver(delivery)]);
    assert.deepEqual(acks.map((a) => a.status).sort(), [
      PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED,
      PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE,
      PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE
    ].sort());
    assert.equal((await healthOf(pilot)).HARVESTER, 90);
  });

  test('never takes the harvester below 10, and still applies a claim on one already there', async () => {
    const pilot = await newPilot('WearFloor');
    await deliver(harvesterWear(pilot, { wearPct: 85 }));
    await deliver(harvesterWear(pilot, { wearPct: 40 }));
    const ack = await deliver(harvesterWear(pilot, { wearPct: 1 }));
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
    assert.equal(ack.authorityRevision, '3');
    assert.equal((await healthOf(pilot)).HARVESTER, 10);
    assert.deepEqual((await ledgerOf(pilot)).map((r) => [r.healthBefore, r.healthAfter]), [[100, 15], [15, 10], [10, 10]]);
  });

  test('signs the health into ship attributes, changing no other attribute', async () => {
    const pilot = await newPilot('WearToken');
    const before = (await loadout(pilot)).ship_attributes;
    assert.equal(before.harvester_health_pct, 100);
    assert.equal(claimsOf(pilot.token).ship_attributes.harvester_health_pct, 100);

    await deliver(harvesterWear(pilot, { wearPct: 30 }));
    assert.deepEqual((await loadout(pilot)).ship_attributes, { ...before, harvester_health_pct: 70 });

    const claims = claimsOf(await logIn(pilot));
    assert.equal(claims.ship_attributes.harvester_health_pct, 70);
    assert.equal(claims.authority_revision, 1);
  });

  test('repair restores the harvester, at its quoted price, and signs it whole again', async () => {
    const pilot = await newPilot('WearRepair');
    await setCredits(pilot, 1_000);
    await deliver(harvesterWear(pilot, { wearPct: 40 }));
    const quoted = (await loadout(pilot)).components.find((c) => c.type === 'HARVESTER');
    assert.equal(quoted.repairCost, 200);

    const response = await repair(pilot, { componentTypes: ['HARVESTER'] });
    assert.equal(response.statusCode, 200, response.body);
    const body = json(response);
    assert.deepEqual(body.repaired.map((r) => [r.type, r.healthBefore, r.cost]), [['HARVESTER', 60, 200]]);
    assert.equal(body.credits, 800);
    assert.equal(body.ship_attributes.harvester_health_pct, 100);
    assert.equal(claimsOf(body.token).ship_attributes.harvester_health_pct, 100);
  });

  test('refuses one for a pilot who does not exist for good', async () => {
    const ack = await deliver(harvesterWear({ id: '00000000-0000-4000-8000-000000000000' }));
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_REJECTED);
  });

  test('rejects a forged, empty or mislabeled delivery and changes nothing', async () => {
    const pilot = await newPilot('WearForged');
    await loadout(pilot);
    const good = harvesterWear(pilot);
    const { PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF: INVALID } = PenaltyRejectionReason;
    const cases = [
      [harvesterWear(pilot, {}, { key: loginKey }), INVALID],
      [harvesterWear(pilot, { wearPct: 0 }), INVALID],
      [harvesterWear(pilot, { nonce: randomBytes(8) }), INVALID],
      [{ ...good, harvesterWear: { ...good.harvesterWear, wearPct: 6 } }, INVALID],
      [{ ...good, deliveryId: `PATROL_FINE:${pilot.id}:${'0'.repeat(32)}` }, PenaltyRejectionReason.PENALTY_REJECTION_REASON_DELIVERY_ID_MISMATCH],
      [{ ...good, kind: PenaltyKind.PENALTY_KIND_PATROL_FINE }, PenaltyRejectionReason.PENALTY_REJECTION_REASON_KIND_PROOF_MISMATCH]
    ];
    for (const [delivery, reason] of cases) {
      const ack = await deliver(delivery);
      assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_REJECTED);
      assert.equal(ack.rejectionReason, reason);
    }
    assert.equal((await healthOf(pilot)).HARVESTER, 100);
    assert.equal(await revisionOf(pilot), 0n);
    assert.equal((await ledgerOf(pilot)).length, 0);
  });

  test('a token reissued from attributes read before the wear still carries it', async () => {
    const pilot = await newPilot('WearStale');
    await loadout(pilot);
    const stale = computeShipAttributes();
    await deliver(harvesterWear(pilot, { wearPct: 20 }));
    const token = await reissueToken(app, { user: claimsOf(pilot.token) }, stale, {});
    assert.equal(claimsOf(token).ship_attributes.harvester_health_pct, 80);
    assert.equal(claimsOf(token).authority_revision, 1);
  });

  test('no token issued at or after the wear ack not-before carries the state from before it', async () => {
    const pilot = await newPilot('WearNotBefore');
    await loadout(pilot);
    const leased = await call(pilot, 'POST', '/game/cargo/lease');
    assert.equal(leased.statusCode, 200, leased.body);
    const { lease_id: leaseId } = json(leased).cargo;
    const user = claimsOf(pilot.token);
    const stale = () => reissueToken(app, { user }, { ...computeShipAttributes(), max_speed_mps: -1 }, { stale: true },
      { cargo: { lease_id: 'stale', lots: [] } });
    const gate = Promise.withResolvers();
    const taken = Promise.withResolvers();
    const holder = app.prisma.$transaction(async (tx) => {
      await lockPilot(tx, pilot.id);
      taken.resolve();
      await gate.promise;
      return reissueToken(app, { user }, computeShipAttributes(), {}, {}, tx);
    });
    await taken.promise;

    const delivery = harvesterWear(pilot, { wearPct: 20 });
    const applied = deliver(delivery);
    await setTimeout(200);
    const reissued = stale();
    const loggedIn = logIn(pilot);
    await setTimeout(1_100);
    await setTimeout(1_000 - (Date.now() % 1_000));
    gate.resolve();

    const [ack, before, during, login] = await Promise.all([applied, holder, reissued, loggedIn]);
    const notBeforeMs = Number(ack.projection.notBeforeMs);
    assert.equal(claimsOf(before).ship_attributes.harvester_health_pct, 100);
    assert.ok(claimsOf(before).iat * 1000 < notBeforeMs, 'a token with the old health is older than not-before');
    for (const token of [during, login]) {
      const claims = claimsOf(token);
      assert.ok(claims.iat * 1000 >= notBeforeMs, 'a token with the wear off is not older than not-before');
      assert.equal(claims.ship_attributes.harvester_health_pct, 80);
      assert.equal(claims.authority_revision, 1);
    }
    assert.notEqual(claimsOf(during).ship_attributes.max_speed_mps, -1);
    assert.deepEqual(claimsOf(during).factions, claimsOf(login).factions);
    assert.equal(claimsOf(during).cargo.lease_id, leaseId);

    await app.prisma.player.update({ where: { id: pilot.id }, data: { authorityNotBeforeMs: BigInt(notBeforeMs - 1_000) } });
    const again = await deliver(delivery);
    assert.equal(again.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
    assert.equal(Number(again.projection.notBeforeMs), notBeforeMs);
  });
});
