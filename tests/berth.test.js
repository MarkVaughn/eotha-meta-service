import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, randomBytes, randomUUID, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  VOUCHER_KEY_ID, app, berthHailReceipt, buyBerth, call, closeApp, credits, dockedReceipt, json, newPilot, receiptAtOrigin, rtseKey,
  setCredits, signedOffer, voucherPublicKey
} from './helpers.js';
import { DockableKind, Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import { BERTH_FEE_CREDITS, BERTH_PERMIT_RENEW_MS, BERTH_PERMIT_SKEW_MS, BERTH_PERMIT_TTL_MS } from '../src/config/docking.js';
import { SUCCESSOR_TYPES, TRAIT_IDS } from '../src/config/captain.js';
import { chargesBerth, permitRefusal } from '../src/lib/berth.js';
import { berthClearanceCode, canonicalBerthPermitPayload, signBerthPermit } from '../src/lib/berth-permit.js';

before(async () => { await app.ready(); });
after(closeApp);

const SHIPYARD = DockableKind.DOCKABLE_KIND_SHIPYARD;
const MIN = 60_000;
const YARD_SYSTEM = '8828308281fffff';

// A docking at the mercenary guild's shipyard: the engine signs it as a thriving dock of kind SHIPYARD.
const yardReceipt = (pilot, overrides = {}) =>
  dockedReceipt(pilot, { dockableKind: SHIPYARD, wealth: Wealth.WEALTH_THRIVING, ...overrides });
const payHail = (pilot, hailReceipt, extra = {}) => call(pilot, 'POST', '/game/dock/berth', { hailReceipt, ...extra });
const listPermits = (pilot) => call(pilot, 'GET', '/game/dock/berth/permits');
const board = (pilot, receipt) => call(pilot, 'POST', '/game/crew/board', { dockedReceipt: receipt });
const permitRows = (pilot) => app.prisma.berthPermit.findMany({ where: { playerId: pilot.id }, orderBy: { issuedAt: 'asc' } });

const assertUnpaid = (res, receipt, label) => {
  assert.equal(res.statusCode, 402, `${label}: ${res.body}`);
  const body = json(res);
  assert.equal(body.code, 'berth_fee_unpaid', label);
  assert.equal(body.fee_credits, BERTH_FEE_CREDITS, label);
  assert.equal(body.station_id, receipt.dockedEntityId, label);
};
const refused = (res, statusCode, code) => {
  assert.equal(res.statusCode, statusCode, res.body);
  assert.equal(json(res).code, code, res.body);
};

// The engine's encodings, written out here rather than with src/lib, so the service is checked against an independent encoder.
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => Buffer.concat([u32(Buffer.byteLength(s)), Buffer.from(s, 'utf8')]);
const id = (uuid) => Buffer.from(uuid.replaceAll('-', ''), 'hex');

// A hail receipt the engine signs at a guild shipyard (eotha-contracts 1.45.0): intent REQUEST_BERTH (5), no governing
// faction. `overrides` replace any field before signing; pass `signer` to sign with another key.
const berthHail = (pilot, overrides = {}, signer = rtseKey) => berthHailReceipt(pilot, { systemH3: YARD_SYSTEM, ...overrides }, signer);

// The EOTHA_BERTH_PERMIT_V1 bytes of a permit as the API sends it.
const permitBytes = (p) => Buffer.concat([
  Buffer.from('EOTHA_BERTH_PERMIT_V1', 'ascii'), str(p.issuer_key_id), str(p.pilot_id), id(p.station_entity_id), str(p.system_h3),
  u64(p.fee_credits), u64(p.issued_at_ms), u64(p.expires_at_ms), Buffer.from(p.nonce, 'base64')
]);

// `permit` is a berth permit for `pilot` at `stationId` in `systemH3`, signed with the service's voucher key, as the
// engine verifies it.
function assertPermit(permit, pilot, stationId, systemH3 = YARD_SYSTEM) {
  assert.ok(permit, 'a permit');
  assert.deepEqual(
    [permit.issuer_key_id, permit.pilot_id, permit.station_entity_id, permit.system_h3, permit.fee_credits],
    [VOUCHER_KEY_ID, pilot.id, stationId, systemH3, BERTH_FEE_CREDITS]
  );
  assert.equal(permit.expires_at_ms, permit.issued_at_ms + BERTH_PERMIT_TTL_MS);
  const nonce = Buffer.from(permit.nonce, 'base64');
  assert.equal(nonce.length, 16);
  assert.match(permit.clearance_code, /^BP-[0-9A-Z]{4}$/);
  assert.equal(permit.clearance_code, berthClearanceCode(nonce));
  assert.equal(verify(null, permitBytes(permit), voucherPublicKey, Buffer.from(permit.signature, 'base64')), true);
}

// Moves the pilot's permits so they expire at `expiresAtMs`, issued the permit's hour before.
const expireAt = (pilot, expiresAtMs) => app.prisma.berthPermit.updateMany({
  where: { playerId: pilot.id },
  data: { expiresAt: new Date(expiresAtMs), issuedAt: new Date(expiresAtMs - BERTH_PERMIT_TTL_MS) }
});

// Runs `fn` with the service's voucher key unset, as when INTEL_VOUCHER_PRIVATE_KEY_FILE is not configured.
async function withoutVoucherKey(fn) {
  const key = app.intelVoucherKey;
  app.intelVoucherKey = null;
  try {
    await fn();
  } finally {
    app.intelVoucherKey = key;
  }
}

// The engine's sale record encoding (eotha-contracts EOTHA_SALE_RECORD_V3), written out here as tests/cargo.test.js does.
const lotBytes = (lots) => [
  u32(lots.length),
  ...lots.flatMap((lot) => [
    str(lot.resourceType), u32(lot.unitsMilli), u32(lot.grade), u32(lot.purityBp),
    str(lot.originSystemH3 ?? ''), str(lot.originFactionId ?? ''), str(lot.customsStatus ?? '')
  ])
];
const saleBytes = (r) => Buffer.concat([
  Buffer.from('EOTHA_SALE_RECORD_V3', 'ascii'),
  str(r.pilotId), str(r.stationId), ...lotBytes(r.items), u64(r.totalCredits), u64(r.soldAtMs),
  Buffer.from(r.nonce, 'base64'), id(r.leaseId), id(r.sessionId), u64(r.seq), ...lotBytes(r.remaining)
]);
const ORE = { resourceType: 'TITANIUM', unitsMilli: 12500, grade: 4, purityBp: 8000 };

describe('the berth permit record', () => {
  // The fixed vectors of eotha-contracts scripts/check-berth-permit-vector.js (and tests/contracts_test.rs): Ed25519
  // seed [7; 32], key id voucher-1, pilot-1, station 07070707-0707-4707-8707-070707070707, nonce 16 x 0xab.
  const VECTOR =
    '454f5448415f42455254485f5045524d49545f5631' +
    '09000000' + '766f75636865722d31' +
    '07000000' + '70696c6f742d31' +
    '07070707070747078707070707070707' +
    '0f000000' + '383832383330383238316666666666' +
    'f401000000000000' +
    'f9464230a1010000' +
    '79357930a1010000' +
    'abababababababababababababababab';
  const SIGNATURE_B64 = 'cP1jLJxaE8ki1AXu+QMoyXgSlPG+8iMpvKOBwVcIzjav1fqUcHGsfZ2DwH1GSi5Di6IyggK+YoBo3WxRG/xpCg==';
  const FEE_750_SIGNATURE_B64 = 'Aob9n9mracD5sZqn9pHTxUALgtHaTlv28qaY5KLiJXn4OQOnTUNU2G8gTDKVoN1FAs2oKB1UC2HBUBHaKCLsBQ==';
  const issuedAtMs = 1791811012345;
  const row = {
    playerId: 'pilot-1',
    stationId: '07070707-0707-4707-8707-070707070707',
    systemH3: YARD_SYSTEM,
    feeCredits: 500,
    issuedAt: new Date(issuedAtMs),
    expiresAt: new Date(issuedAtMs + 3_600_000),
    nonce: Buffer.alloc(16, 0xab)
  };
  const voucherKey = {
    keyId: 'voucher-1',
    privateKey: createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
      format: 'der',
      type: 'pkcs8'
    })
  };

  test('signs the eotha-contracts 1.45.0 fixed vector', () => {
    assert.equal(BERTH_PERMIT_TTL_MS, 3_600_000);
    const payload = canonicalBerthPermitPayload({
      issuerKeyId: 'voucher-1', pilotId: 'pilot-1', stationEntityId: row.stationId, systemH3: YARD_SYSTEM, feeCredits: 500,
      issuedAtMs, expiresAtMs: issuedAtMs + 3_600_000, nonce: row.nonce
    });
    assert.equal(payload.toString('hex'), VECTOR);
    assert.equal(payload.length, 120);
    const permit = signBerthPermit(voucherKey, row);
    assert.deepEqual(permit, {
      issuer_key_id: 'voucher-1',
      pilot_id: 'pilot-1',
      station_entity_id: row.stationId,
      system_h3: YARD_SYSTEM,
      fee_credits: 500,
      issued_at_ms: issuedAtMs,
      expires_at_ms: issuedAtMs + 3_600_000,
      nonce: row.nonce.toString('base64'),
      signature: SIGNATURE_B64,
      clearance_code: 'BP-I82U'
    });
    assert.deepEqual(permitBytes(permit), payload);
    // The fee is signed: another fee is another signature.
    assert.equal(signBerthPermit(voucherKey, { ...row, feeCredits: 750 }).signature, FEE_750_SIGNATURE_B64);
  });

  test('refuses to sign a malformed station or nonce', () => {
    assert.throws(() => signBerthPermit(voucherKey, { ...row, nonce: Buffer.alloc(15) }), /nonce/);
    assert.throws(() => signBerthPermit(voucherKey, { ...row, stationId: 'not-a-uuid' }), /stationEntityId/);
  });
});

describe('which docks charge a berth', () => {
  test('only a dock whose receipt signs SHIPYARD charges one', async () => {
    assert.equal(BERTH_FEE_CREDITS, 500);
    assert.equal(BERTH_PERMIT_RENEW_MS, 10 * MIN);
    assert.equal(BERTH_PERMIT_SKEW_MS, 5_000);
    assert.equal(chargesBerth({ dockableKind: SHIPYARD }), true);
    for (const kind of [DockableKind.DOCKABLE_KIND_UNSPECIFIED, DockableKind.DOCKABLE_KIND_COLONY, DockableKind.DOCKABLE_KIND_TRADING, 99]) {
      assert.equal(chargesBerth({ dockableKind: kind }), false, String(kind));
    }
    const pilot = await newPilot('BerthKinds');
    assert.equal(await permitRefusal(app.prisma, pilot.id, dockedReceipt(pilot)), null);
    assert.equal((await permitRefusal(app.prisma, pilot.id, yardReceipt(pilot))).code, 'berth_fee_unpaid');
  });

  test('an ordinary dock owes no berth: its services are open without a permit', async () => {
    const pilot = await newPilot('BerthElsewhere');
    await setCredits(pilot, 1000);
    const receipt = dockedReceipt(pilot);
    assert.equal((await board(pilot, receipt)).statusCode, 200);
    assert.equal(await credits(pilot), 1000);
    assert.deepEqual(await permitRows(pilot), []);
  });
});

describe('POST /game/dock/berth with a hail receipt', () => {
  test('buys a signed permit for the hailed yard once; a repeat of the receipt is answered with it, uncharged', async () => {
    const pilot = await newPilot('BerthHail');
    await setCredits(pilot, 1200);
    const hail = berthHail(pilot);
    const startedAt = Date.now();
    const res = await payHail(pilot, hail, { stationId: hail.stationEntityId });
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.deepEqual(
      [body.success, body.station_id, body.fee_credits, body.charged_credits, body.replayed, body.credits],
      [true, hail.stationEntityId, 500, 500, false, 700]
    );
    assertPermit(body.permit, pilot, hail.stationEntityId);
    assert.ok(body.permit.issued_at_ms >= startedAt && body.permit.issued_at_ms <= Date.now());
    assert.equal(await credits(pilot), 700);

    const replay = json(await payHail(pilot, hail));
    assert.deepEqual([replay.charged_credits, replay.replayed, replay.credits], [0, true, 700]);
    assert.deepEqual(replay.permit, body.permit);
    const rows = await permitRows(pilot);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].proof, 'HAIL');
  });

  test('a receipt already answered is answered again after its 60 s, while a new stale one is refused', async () => {
    const pilot = await newPilot('BerthHailLate');
    await setCredits(pilot, 1000);
    const hail = berthHail(pilot, { issuedAtMs: Date.now() - 56_000 });
    const first = json(await payHail(pilot, hail));
    assert.equal(first.charged_credits, 500);
    await sleep(Math.max(0, hail.issuedAtMs + 60_001 - Date.now()));
    const again = json(await payHail(pilot, hail));
    assert.deepEqual([again.charged_credits, again.replayed, again.permit], [0, true, first.permit]);

    const stale = berthHail(pilot, { stationEntityId: randomUUID(), issuedAtMs: Date.now() - 61_000 });
    refused(await payHail(pilot, stale), 403, 'hail_receipt_expired');
    assert.equal(await credits(pilot), 500);
    assert.equal((await permitRows(pilot)).length, 1);
  });

  test('a new hail while a permit has 10 minutes or more left gets that permit; within its last 10 minutes a new one is sold', async () => {
    const pilot = await newPilot('BerthRenew');
    await setCredits(pilot, 2000);
    const first = berthHail(pilot);
    const bought = json(await payHail(pilot, first));
    assert.equal(bought.charged_credits, 500);

    const second = berthHail(pilot, { stationEntityId: first.stationEntityId });
    const held = json(await payHail(pilot, second));
    assert.deepEqual([held.charged_credits, held.replayed, held.permit], [0, true, bought.permit]);
    assert.equal(await credits(pilot), 1500);

    // Ten minutes and more left still answers with the held permit; less sells a new hour.
    await expireAt(pilot, Date.now() + BERTH_PERMIT_RENEW_MS + MIN);
    const third = json(await payHail(pilot, berthHail(pilot, { stationEntityId: first.stationEntityId })));
    assert.deepEqual([third.charged_credits, third.replayed], [0, true]);
    await expireAt(pilot, Date.now() + BERTH_PERMIT_RENEW_MS - MIN);
    const renewed = json(await payHail(pilot, berthHail(pilot, { stationEntityId: first.stationEntityId })));
    assert.deepEqual([renewed.charged_credits, renewed.replayed], [500, false]);
    assertPermit(renewed.permit, pilot, first.stationEntityId);
    assert.notEqual(renewed.permit.nonce, bought.permit.nonce);
    // The receipt answered with the old permit is still answered with it.
    assert.deepEqual(json(await payHail(pilot, second)).permit.nonce, bought.permit.nonce);

    // Another yard is another permit.
    const elsewhere = json(await payHail(pilot, berthHail(pilot)));
    assert.equal(elsewhere.charged_credits, 500);
    assert.equal(await credits(pilot), 500);
    assert.equal((await permitRows(pilot)).length, 3);
  });

  test('concurrent payments, with one receipt or several, charge once', async () => {
    const pilot = await newPilot('BerthHailRace');
    await setCredits(pilot, 3000);
    const hail = berthHail(pilot);
    const same = await Promise.all([payHail(pilot, hail), payHail(pilot, hail), payHail(pilot, hail)]);
    assert.deepEqual(same.map((res) => res.statusCode), [200, 200, 200]);
    assert.deepEqual(same.map((res) => json(res).charged_credits).sort((a, b) => a - b), [0, 0, 500]);

    const yard = randomUUID();
    const several = await Promise.all([1, 2, 3].map(() => payHail(pilot, berthHail(pilot, { stationEntityId: yard }))));
    assert.deepEqual(several.map((res) => res.statusCode), [200, 200, 200]);
    assert.deepEqual(several.map((res) => json(res).charged_credits).sort((a, b) => a - b), [0, 0, 500]);
    assert.equal(new Set(several.map((res) => json(res).permit.nonce)).size, 1);
    assert.equal(await credits(pilot), 2000);
    assert.equal((await permitRows(pilot)).length, 2);
  });

  test('refuses a receipt that is not a berth hail of this pilot, before charging anything', async () => {
    const pilot = await newPilot('BerthHailBad');
    await setCredits(pilot, 1000);
    const other = await newPilot('BerthHailOther');
    refused(await payHail(pilot, berthHail(other)), 403, 'hail_receipt_invalid');
    const forged = berthHail(pilot);
    refused(await payHail(pilot, { ...forged, systemH3: '8828308283fffff' }), 403, 'hail_receipt_invalid');
    refused(await payHail(pilot, berthHail(pilot, {}, createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 9)]), format: 'der', type: 'pkcs8'
    }))), 403, 'hail_receipt_invalid');
    // A mining permit or docking code hail, and an intent 5 receipt at a faction station, buy no berth.
    for (const overrides of [{ hailIntent: 2 }, { hailIntent: 1 }, { controllingFactionId: 'alpha' }]) {
      refused(await payHail(pilot, berthHail(pilot, overrides)), 403, 'hail_receipt_wrong_intent');
    }
    const hail = berthHail(pilot);
    refused(await payHail(pilot, hail, { stationId: randomUUID() }), 403, 'hail_receipt_wrong_station');
    assert.equal(await credits(pilot), 1000);
    assert.deepEqual(await permitRows(pilot), []);
  });

  test('a station lockout at the yard refuses the payment before charging', async () => {
    const pilot = await newPilot('BerthHailLocked');
    await setCredits(pilot, 1000);
    const hail = berthHail(pilot);
    await app.prisma.stationLockout.create({
      data: { playerId: pilot.id, stationId: hail.stationEntityId, until: new Date(Date.now() + 30 * MIN), tier: 0 }
    });
    refused(await payHail(pilot, hail), 403, 'station_locked_out');
    assert.equal(await credits(pilot), 1000);
    assert.deepEqual(await permitRows(pilot), []);
  });

  test('a fee the pilot cannot afford is refused 402 and changes nothing', async () => {
    const pilot = await newPilot('BerthHailBroke');
    await setCredits(pilot, 499);
    const res = await payHail(pilot, berthHail(pilot));
    assert.equal(res.statusCode, 402, res.body);
    assert.deepEqual(json(res), {
      error: 'Not enough credits for the berth fee; fee_credits is its price.', code: 'insufficient_credits', fee_credits: 500, credits: 499
    });
    assert.equal(await credits(pilot), 499);
    assert.deepEqual(await permitRows(pilot), []);
  });

  test('takes only a hail receipt: a berth is never bought after docking', async () => {
    const pilot = await newPilot('BerthProofs');
    await setCredits(pilot, 1000);
    const hail = berthHail(pilot);
    const docked = yardReceipt(pilot, { dockedEntityId: hail.stationEntityId });
    for (const body of [{ dockedReceipt: docked }, { hailReceipt: hail, dockedReceipt: docked }, {}]) {
      const res = await call(pilot, 'POST', '/game/dock/berth', body);
      assert.equal(res.statusCode, 400, res.body);
    }
    // The yard's docking status route of the pay-after-docking desk is gone with it.
    assert.equal((await call(pilot, 'POST', '/game/dock/berth/status', { dockedReceipt: docked })).statusCode, 404);
    assert.equal(await credits(pilot), 1000);
    assert.deepEqual(await permitRows(pilot), []);
  });

  test('without the voucher key nothing is charged: 503 berth_permit_key_not_configured', async () => {
    const pilot = await newPilot('BerthNoKey');
    await setCredits(pilot, 1000);
    await withoutVoucherKey(async () => {
      refused(await payHail(pilot, berthHail(pilot)), 503, 'berth_permit_key_not_configured');
      refused(await listPermits(pilot), 503, 'berth_permit_key_not_configured');
    });
    assert.equal(await credits(pilot), 1000);
    assert.deepEqual(await permitRows(pilot), []);
  });
});

describe('a permit covers dockings at its yard', () => {
  test('a docking that completes inside the permit\'s window, give or take 5 s, and no other', async () => {
    const pilot = await newPilot('BerthCover');
    await setCredits(pilot, 1000);
    const hail = berthHail(pilot);
    const earlier = yardReceipt(pilot, { dockedEntityId: hail.stationEntityId, dockedAtMs: Date.now() - MIN });
    const { permit } = json(await payHail(pilot, hail));
    const yard = hail.stationEntityId;

    // Docked after paying: covered, and docked again at the same yard within the hour, covered again.
    assert.equal((await board(pilot, yardReceipt(pilot, { dockedEntityId: yard }))).statusCode, 200);
    const redock = yardReceipt(pilot, { dockedEntityId: yard, dockedAtMs: permit.issued_at_ms + 40 * MIN });
    assert.equal(await permitRefusal(app.prisma, pilot.id, redock), null);

    // A docking that completed before the permit was bought is not covered by it, nor another yard or pilot.
    assertUnpaid(await board(pilot, earlier), earlier, 'a docking from before the permit');
    const otherYard = yardReceipt(pilot);
    assertUnpaid(await board(pilot, otherYard), otherYard, 'another yard');
    const stranger = await newPilot('BerthCoverStranger');
    const theirs = yardReceipt(stranger, { dockedEntityId: yard });
    assertUnpaid(await board(stranger, theirs), theirs, 'another pilot');

    // Expired: a docking that completed while it ran, or within the skew after, stays covered; a later one is not.
    const expiresAtMs = Date.now() - 10_000;
    await expireAt(pilot, expiresAtMs);
    const during = yardReceipt(pilot, { dockedEntityId: yard, dockedAtMs: expiresAtMs - MIN });
    assert.equal((await board(pilot, during)).statusCode, 200);
    const withinSkew = yardReceipt(pilot, { dockedEntityId: yard, dockedAtMs: expiresAtMs + BERTH_PERMIT_SKEW_MS - 1_000 });
    assert.equal((await board(pilot, withinSkew)).statusCode, 200);
    const late = yardReceipt(pilot, { dockedEntityId: yard, dockedAtMs: expiresAtMs + BERTH_PERMIT_SKEW_MS + 1_000 });
    assertUnpaid(await board(pilot, late), late, 'a docking after expiry');
    assert.equal(await credits(pilot), 500);
  });
});

describe('GET /game/dock/berth/permits', () => {
  test('lists the fee and the permits that still run, signed, latest expiry first', async () => {
    const pilot = await newPilot('BerthList');
    await setCredits(pilot, 2000);
    const empty = await listPermits(pilot);
    assert.equal(empty.statusCode, 200, empty.body);
    assert.deepEqual(json(empty), { fee_credits: 500, permits: [], credits: 2000 });

    const first = json(await payHail(pilot, berthHail(pilot))).permit;
    await app.prisma.berthPermit.updateMany({
      where: { playerId: pilot.id },
      data: { issuedAt: new Date(Date.now() - 30 * MIN), expiresAt: new Date(Date.now() - 30 * MIN + BERTH_PERMIT_TTL_MS) }
    });
    const second = json(await payHail(pilot, berthHail(pilot))).permit;
    const third = json(await payHail(pilot, berthHail(pilot))).permit;
    await app.prisma.berthPermit.update({
      where: { nonce: Buffer.from(third.nonce, 'base64') },
      data: { issuedAt: new Date(Date.now() - 2 * BERTH_PERMIT_TTL_MS), expiresAt: new Date(Date.now() - BERTH_PERMIT_TTL_MS) }
    });
    const body = json(await listPermits(pilot));
    assert.deepEqual([body.fee_credits, body.credits], [500, 500]);
    assert.deepEqual(body.permits.map((p) => p.nonce), [second.nonce, first.nonce]);
    assert.deepEqual(body.permits[0], second);
    for (const permit of body.permits) assertPermit(permit, pilot, permit.station_entity_id);
  });
});


describe('the migration that drops the pay-after-docking berth', () => {
  test('deletes the permits backfilled from legacy payments and no other', async () => {
    const pilot = await newPilot('BerthDropLegacy');
    const permit = (systemH3) => ({
      playerId: pilot.id, stationId: randomUUID(), systemH3, feeCredits: 500, nonce: randomBytes(16),
      issuedAt: new Date(), expiresAt: new Date(Date.now() + BERTH_PERMIT_TTL_MS), proof: 'HAIL'
    });
    await app.prisma.berthPermit.create({ data: permit('') });
    const kept = await app.prisma.berthPermit.create({ data: permit(YARD_SYSTEM) });

    // The migration's delete statement, run for this pilot's permits only.
    const migration = readFileSync(new URL('../prisma/migrations/20261209020000_drop_berth_payments/migration.sql', import.meta.url), 'utf8');
    const statement = migration.match(/DELETE FROM "BerthPermit" WHERE "systemH3" = '';/)[0].replace(/;$/, '');
    await app.prisma.$executeRawUnsafe(`${statement} AND "playerId" = '${pilot.id}'::uuid`);

    assert.deepEqual((await permitRows(pilot)).map((row) => row.id), [kept.id]);
  });
});

describe('the yard\'s services wait on the berth', () => {
  test('every gated docked service at the yard is refused 402 berth_fee_unpaid until a permit covers the docking', async () => {
    const pilot = await newPilot('BerthGate');
    await setCredits(pilot, 100_000);
    const receipt = yardReceipt(pilot);
    const offer = signedOffer(pilot);
    const atOrigin = receiptAtOrigin(pilot, offer, { dockableKind: SHIPYARD, wealth: Wealth.WEALTH_THRIVING });
    const claim = {
      missionId: randomUUID(), playerShipId: pilot.id, destinationStationId: receipt.dockedEntityId, acceptedAtMs: 1, completedAtMs: 2,
      durationTakenMs: 1, rewardCredits: 1, reputationChange: 0, signature: randomBytes(64).toString('base64')
    };
    const requests = [
      ['upgrade', 'POST', '/ship/upgrade', { componentType: 'SENSORS', targetTier: 2 }],
      ['repair', 'POST', '/ship/repair', {}],
      ['crew board', 'POST', '/game/crew/board', {}],
      ['crew hire', 'POST', '/game/crew/hire', { candidateId: 'cand-0-0123abcd' }],
      ['crew dismiss', 'POST', '/game/crew/dismiss', { crewId: randomUUID() }],
      ['crew standby', 'POST', '/game/crew/standby', { crewId: randomUUID() }],
      ['crew activate', 'POST', '/game/crew/activate', { crewId: randomUUID() }],
      ['crew jury-rig', 'POST', '/game/crew/jury-rig', { crewId: randomUUID(), componentTypes: [] }],
      ['crew promote', 'POST', '/game/crew/promote', { crewId: randomUUID() }],
      ['crew treatment', 'POST', '/game/crew/treat-trauma', { crewId: randomUUID() }],
      ['shore leave', 'POST', '/game/crew/shore-leave', {}],
      ['back pay with a receipt', 'POST', '/game/crew/pay-arrears', {}],
      ['inn stay', 'POST', '/game/captain/rest', {}],
      ['trait', 'POST', '/game/captain/trait', { traitId: TRAIT_IDS[0] }],
      ['retirement', 'POST', '/game/captain/retire', { successorType: Object.values(SUCCESSOR_TYPES)[0] }],
      ['doctrine', 'POST', '/game/captain/doctrine', { retiredCaptainId: randomUUID(), active: true }],
      ['captain jury-rig', 'POST', '/game/captain/jury-rig', { componentTypes: [] }],
      ['colors', 'POST', '/game/factions/colors', { factionId: null }],
      ['renounce a Paragon', 'POST', '/game/factions/renounce-paragon', { currentParagonFactionId: 'alpha' }],
      ['mining permit while docked', 'POST', '/game/factions/mining-permit', {}],
      ['export clearance', 'POST', '/game/cargo/clear-export', {}],
      ['intel terminal', 'GET', `/game/intel/pool?receipt=${encodeURIComponent(JSON.stringify(receipt))}`, undefined],
      ['intel gathering', 'POST', '/game/intel/gather', { item: {}, expectedCostCredits: 0 }],
      ['mission accept', 'POST', '/game/missions/accept', { offer, dockedReceipt: atOrigin }],
      ['hostage disembark', 'POST', '/game/missions/disembark', { missionId: randomUUID() }],
      ['mission abandon while docked', 'POST', '/game/missions/abandon', {}],
      ['mission completion while docked', 'POST', '/game/missions/complete', { claim }]
    ];
    for (const [label, method, url, payload] of requests) {
      const body = payload && { dockedReceipt: receipt, ...payload };
      assertUnpaid(await call(pilot, method, url, body), body?.dockedReceipt ?? receipt, label);
    }
    assert.equal(await credits(pilot), 100_000);

    // Paid when hailing the yard, the next docking there does business: the board opens and the workshop looks the ship over.
    assert.equal((await buyBerth(pilot, receipt.dockedEntityId)).statusCode, 200);
    const docked = yardReceipt(pilot, { dockedEntityId: receipt.dockedEntityId });
    const opened = await board(pilot, docked);
    assert.equal(opened.statusCode, 200, opened.body);
    const repair = await call(pilot, 'POST', '/ship/repair', { dockedReceipt: docked });
    assert.equal(repair.statusCode, 409, repair.body);
    assert.equal(json(repair).code, 'nothing_to_repair');
  });

  test('a station lockout at the yard is answered before the berth', async () => {
    const pilot = await newPilot('BerthLocked');
    await setCredits(pilot, 1000);
    const receipt = yardReceipt(pilot);
    await app.prisma.stationLockout.create({
      data: { playerId: pilot.id, stationId: receipt.dockedEntityId, until: new Date(Date.now() + 30 * MIN), tier: 0 }
    });
    for (const [url, body] of [['/game/crew/board', {}], ['/game/missions/disembark', { missionId: randomUUID() }]]) {
      refused(await call(pilot, 'POST', url, { ...body, dockedReceipt: receipt }), 403, 'station_locked_out');
    }
    assert.equal(await credits(pilot), 1000);
  });

  test('a broke pilot can still sell cargo and charts at the yard, then pay its berth with the proceeds when hailing it', async () => {
    const pilot = await newPilot('BerthSell');
    const receipt = yardReceipt(pilot);
    const leased = await call(pilot, 'POST', '/game/cargo/lease');
    assert.equal(leased.statusCode, 200, leased.body);
    const fields = {
      pilotId: pilot.id,
      stationId: receipt.dockedEntityId,
      items: [ORE],
      totalCredits: 1000,
      soldAtMs: Date.now(),
      nonce: randomBytes(16).toString('base64'),
      leaseId: json(leased).cargo.lease_id,
      sessionId: randomUUID(),
      seq: 1,
      remaining: []
    };
    const saleRecord = { ...fields, signature: sign(null, saleBytes(fields), rtseKey).toString('base64') };
    const sold = await call(pilot, 'POST', '/game/cargo/sell', { saleRecord, dockedReceipt: receipt });
    assert.equal(sold.statusCode, 200, sold.body);
    assert.equal(await credits(pilot), 1000);
    // A chart sale at the unpaid yard is not held back by the berth either (this pilot holds no such chart).
    const chart = await call(pilot, 'POST', '/game/charts/sell', { planetId: 'no-such-chart', stationId: receipt.dockedEntityId, dockedReceipt: receipt });
    assert.equal(chart.statusCode, 404, chart.body);

    const paid = await buyBerth(pilot, receipt.dockedEntityId);
    assert.equal(paid.statusCode, 200, paid.body);
    assert.deepEqual([json(paid).charged_credits, json(paid).credits], [500, 500]);
  });
});
