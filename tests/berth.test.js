import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, randomBytes, randomUUID, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  VOUCHER_KEY_ID, app, call, closeApp, credits, dockedReceipt, json, newPilot, receiptAtOrigin, rtseKey, setCredits, signedOffer,
  voucherPublicKey
} from './helpers.js';
import { DockableKind, Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import {
  BERTH_FEE_CREDITS, BERTH_PERMIT_RENEW_MS, BERTH_PERMIT_SKEW_MS, BERTH_PERMIT_TTL_MS, BERTH_REDOCK_GRACE_MS
} from '../src/config/docking.js';
import { TRAIT_IDS } from '../src/config/captain.js';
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
const pay = (pilot, receipt, extra = {}) => call(pilot, 'POST', '/game/dock/berth', { dockedReceipt: receipt, ...extra });
const payHail = (pilot, hailReceipt, extra = {}) => call(pilot, 'POST', '/game/dock/berth', { hailReceipt, ...extra });
const status = (pilot, receipt) => call(pilot, 'POST', '/game/dock/berth/status', { dockedReceipt: receipt });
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
function berthHail(pilot, overrides = {}, signer = rtseKey) {
  const receipt = {
    pilotId: pilot.id,
    stationEntityId: randomUUID(),
    systemH3: YARD_SYSTEM,
    controllingFactionId: '',
    hailIntent: 5,
    issuedAtMs: Date.now(),
    nonce: randomBytes(16).toString('base64'),
    ...overrides
  };
  const bytes = Buffer.concat([
    Buffer.from('EOTHA_HAIL_RECEIPT_V1', 'ascii'), str(receipt.pilotId), id(receipt.stationEntityId), str(receipt.systemH3),
    str(receipt.controllingFactionId), u32(receipt.hailIntent), u64(receipt.issuedAtMs), Buffer.from(receipt.nonce, 'base64')
  ]);
  return { ...receipt, signature: overrides.signature ?? sign(null, bytes, signer).toString('base64') };
}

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
    assert.equal(BERTH_REDOCK_GRACE_MS, 60 * MIN);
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

  test('an ordinary dock owes no berth: its status says so, a payment is refused and its services are open', async () => {
    const pilot = await newPilot('BerthElsewhere');
    await setCredits(pilot, 1000);
    const receipt = dockedReceipt(pilot);
    const res = await status(pilot, receipt);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(json(res), {
      station_id: receipt.dockedEntityId, berth_required: false, fee_credits: 0, paid: true, berth: null, credits: 1000
    });
    refused(await pay(pilot, receipt), 409, 'berth_not_required');
    assert.equal(await credits(pilot), 1000);
    assert.equal((await board(pilot, receipt)).statusCode, 200);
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
    assert.deepEqual(body.berth, {
      station_id: hail.stationEntityId,
      docked_at_ms: null,
      paid_at_ms: body.permit.issued_at_ms,
      fee_credits: 500,
      redock_covered_until_ms: body.permit.expires_at_ms
    });
    assert.equal(await credits(pilot), 700);

    const replay = json(await payHail(pilot, hail));
    assert.deepEqual([replay.charged_credits, replay.replayed, replay.credits], [0, true, 700]);
    assert.deepEqual(replay.permit, body.permit);
    const rows = await permitRows(pilot);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].proof, rows[0].coversDockedAtMs], ['HAIL', null]);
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

  test('takes exactly one proof', async () => {
    const pilot = await newPilot('BerthProofs');
    await setCredits(pilot, 1000);
    const hail = berthHail(pilot);
    const both = await call(pilot, 'POST', '/game/dock/berth', { hailReceipt: hail, dockedReceipt: yardReceipt(pilot, { dockedEntityId: hail.stationEntityId }) });
    assert.equal(both.statusCode, 400, both.body);
    const neither = await call(pilot, 'POST', '/game/dock/berth', {});
    assert.equal(neither.statusCode, 400, neither.body);
    assert.equal(await credits(pilot), 1000);
  });

  test('without the voucher key nothing is charged: 503 berth_permit_key_not_configured', async () => {
    const pilot = await newPilot('BerthNoKey');
    await setCredits(pilot, 1000);
    await withoutVoucherKey(async () => {
      refused(await payHail(pilot, berthHail(pilot)), 503, 'berth_permit_key_not_configured');
      refused(await pay(pilot, yardReceipt(pilot)), 503, 'berth_permit_key_not_configured');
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

    // Docked after paying: covered; the status names the permit.
    const docked = yardReceipt(pilot, { dockedEntityId: yard });
    assert.equal((await board(pilot, docked)).statusCode, 200);
    const seen = json(await status(pilot, docked));
    assert.deepEqual([seen.paid, seen.berth.paid_at_ms, seen.berth.docked_at_ms], [true, permit.issued_at_ms, null]);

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

describe('POST /game/dock/berth with a docked receipt', () => {
  test('needs a current docked receipt for the dock the client names', async () => {
    const pilot = await newPilot('BerthReceipt');
    await setCredits(pilot, 1000);
    const receipt = yardReceipt(pilot);
    refused(await pay(pilot, receipt, { stationId: randomUUID() }), 403, 'docked_receipt_wrong_station');
    refused(await pay(pilot, { ...receipt, dockableKind: DockableKind.DOCKABLE_KIND_COLONY }), 403, 'docked_receipt_invalid');
    const expired = yardReceipt(pilot, { dockedAtMs: Date.now() - 20 * MIN, issuedAtMs: Date.now() - 10 * MIN });
    refused(await pay(pilot, expired), 403, 'docked_receipt_expired');
    assert.equal(await credits(pilot), 1000);
    assert.deepEqual(await permitRows(pilot), []);
  });

  test('buys a permit covering the docking once; a replay is answered with it, uncharged', async () => {
    const pilot = await newPilot('BerthPay');
    await setCredits(pilot, 1200);
    const receipt = yardReceipt(pilot);
    const before = await status(pilot, receipt);
    assert.equal(before.statusCode, 200, before.body);
    assert.deepEqual(json(before), {
      station_id: receipt.dockedEntityId, berth_required: true, fee_credits: 500, paid: false, berth: null, credits: 1200
    });

    const startedAt = Date.now();
    const res = await pay(pilot, receipt, { stationId: receipt.dockedEntityId });
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.deepEqual(
      [body.success, body.station_id, body.fee_credits, body.charged_credits, body.replayed, body.credits],
      [true, receipt.dockedEntityId, 500, 500, false, 700]
    );
    assertPermit(body.permit, pilot, receipt.dockedEntityId, receipt.systemH3);
    assert.equal(body.berth.station_id, receipt.dockedEntityId);
    assert.equal(body.berth.docked_at_ms, receipt.dockedAtMs);
    assert.equal(body.berth.fee_credits, 500);
    assert.ok(body.berth.paid_at_ms >= startedAt && body.berth.paid_at_ms <= Date.now());
    assert.equal(body.berth.redock_covered_until_ms, body.berth.paid_at_ms + BERTH_PERMIT_TTL_MS);
    assert.equal(await credits(pilot), 700);

    const after = json(await status(pilot, receipt));
    assert.deepEqual([after.paid, after.berth], [true, body.berth]);

    const replay = json(await pay(pilot, receipt));
    assert.deepEqual([replay.charged_credits, replay.replayed, replay.berth, replay.permit, replay.credits], [0, true, body.berth, body.permit, 700]);
    // A fresh receipt for the same docking is the same docking.
    const reissued = json(await pay(pilot, yardReceipt(pilot, { dockedEntityId: receipt.dockedEntityId, dockedAtMs: receipt.dockedAtMs })));
    assert.deepEqual([reissued.charged_credits, reissued.replayed, reissued.permit], [0, true, body.permit]);
    assert.equal(await credits(pilot), 700);
    const rows = await permitRows(pilot);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].proof, Number(rows[0].coversDockedAtMs)], ['DOCKED', receipt.dockedAtMs]);
  });

  test('a permit bought while docked covers that docking even though it completed before the permit was issued', async () => {
    const pilot = await newPilot('BerthDockedEarly');
    await setCredits(pilot, 1000);
    const receipt = yardReceipt(pilot, { dockedAtMs: Date.now() - 4 * MIN });
    assertUnpaid(await board(pilot, receipt), receipt, 'unpaid');
    assert.equal(json(await pay(pilot, receipt)).charged_credits, 500);
    assert.equal((await board(pilot, receipt)).statusCode, 200);
  });

  test('concurrent payments for one docking charge it once', async () => {
    const pilot = await newPilot('BerthRace');
    await setCredits(pilot, 2000);
    const receipt = yardReceipt(pilot);
    const results = await Promise.all([pay(pilot, receipt), pay(pilot, receipt), pay(pilot, receipt)]);
    assert.deepEqual(results.map((res) => res.statusCode), [200, 200, 200]);
    assert.deepEqual(results.map((res) => json(res).charged_credits).sort((a, b) => a - b), [0, 0, 500]);
    assert.equal(await credits(pilot), 1500);
    assert.equal((await permitRows(pilot)).length, 1);
  });

  test('a fee the pilot cannot afford is refused 402 and changes nothing', async () => {
    const pilot = await newPilot('BerthBroke');
    await setCredits(pilot, 499);
    const receipt = yardReceipt(pilot);
    const res = await pay(pilot, receipt);
    assert.equal(res.statusCode, 402, res.body);
    assert.deepEqual(json(res), {
      error: 'Not enough credits for the berth fee; fee_credits is its price.', code: 'insufficient_credits', fee_credits: 500, credits: 499
    });
    assert.equal(await credits(pilot), 499);
    assert.deepEqual(await permitRows(pilot), []);
    assert.equal(json(await status(pilot, receipt)).paid, false);
  });

  test('a station lockout at the yard is answered before the berth', async () => {
    const pilot = await newPilot('BerthLocked');
    await setCredits(pilot, 1000);
    const receipt = yardReceipt(pilot);
    await app.prisma.stationLockout.create({
      data: { playerId: pilot.id, stationId: receipt.dockedEntityId, until: new Date(Date.now() + 30 * MIN), tier: 0 }
    });
    for (const res of [await pay(pilot, receipt), await status(pilot, receipt), await board(pilot, receipt)]) {
      refused(res, 403, 'station_locked_out');
    }
    assert.equal(await credits(pilot), 1000);
  });

  test('a legacy berth payment still covers its docking and its re-dock hour; paying again answers with it', async () => {
    const pilot = await newPilot('BerthLegacy');
    await setCredits(pilot, 1000);
    const receipt = yardReceipt(pilot, { dockedAtMs: Date.now() - 10 * MIN });
    const paidAt = new Date(Date.now() - 5 * MIN);
    await app.prisma.berthPayment.create({
      data: { playerId: pilot.id, stationId: receipt.dockedEntityId, dockedAtMs: BigInt(receipt.dockedAtMs), feeCredits: 500, paidAt }
    });
    assert.equal((await board(pilot, receipt)).statusCode, 200);
    const redock = yardReceipt(pilot, { dockedEntityId: receipt.dockedEntityId });
    assert.equal((await board(pilot, redock)).statusCode, 200);
    const res = json(await pay(pilot, receipt));
    assert.deepEqual([res.charged_credits, res.replayed, res.permit], [0, true, null]);
    assert.deepEqual(res.berth, {
      station_id: receipt.dockedEntityId,
      docked_at_ms: receipt.dockedAtMs,
      paid_at_ms: paidAt.getTime(),
      fee_credits: 500,
      redock_covered_until_ms: paidAt.getTime() + BERTH_REDOCK_GRACE_MS
    });
    assert.equal(await credits(pilot), 1000);
    assert.deepEqual(await permitRows(pilot), []);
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
    // A permit backfilled from a legacy payment names no system: it is never listed.
    await app.prisma.berthPermit.create({
      data: {
        playerId: pilot.id, stationId: randomUUID(), systemH3: '', feeCredits: 500, nonce: randomBytes(16),
        issuedAt: new Date(), expiresAt: new Date(Date.now() + BERTH_PERMIT_TTL_MS), proof: 'DOCKED', coversDockedAtMs: BigInt(Date.now())
      }
    });

    const body = json(await listPermits(pilot));
    assert.deepEqual([body.fee_credits, body.credits], [500, 500]);
    assert.deepEqual(body.permits.map((p) => p.nonce), [second.nonce, first.nonce]);
    assert.deepEqual(body.permits[0], second);
    for (const permit of body.permits) assertPermit(permit, pilot, permit.station_entity_id);
  });
});

describe('the berth permits migration', () => {
  test('backfills one permit for each legacy payment, once', async () => {
    const pilot = await newPilot('BerthBackfill');
    const stationId = randomUUID();
    const paidAt = new Date(Date.now() - 20 * MIN);
    const dockedAtMs = Date.now() - 25 * MIN;
    await app.prisma.berthPayment.create({ data: { playerId: pilot.id, stationId, dockedAtMs: BigInt(dockedAtMs), feeCredits: 500, paidAt } });

    // The migration's backfill statement, run for this pilot's payments only.
    const migration = readFileSync(new URL('../prisma/migrations/20261209010000_berth_permits/migration.sql', import.meta.url), 'utf8');
    const backfill = migration.slice(migration.indexOf('INSERT INTO "BerthPermit"')).trim().replace(/;$/, '');
    const scoped = backfill.replace('FROM "BerthPayment" b', `FROM (SELECT * FROM "BerthPayment" WHERE "playerId" = '${pilot.id}'::uuid) b`);
    assert.notEqual(scoped, backfill);
    await app.prisma.$executeRawUnsafe(scoped);
    await app.prisma.$executeRawUnsafe(scoped);

    const rows = await permitRows(pilot);
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.deepEqual(
      [row.stationId, row.systemH3, row.feeCredits, row.proof, Number(row.coversDockedAtMs), row.issuedAt.getTime(), row.expiresAt.getTime(), row.nonce.length],
      [stationId, '', 500, 'DOCKED', dockedAtMs, paidAt.getTime(), paidAt.getTime() + BERTH_PERMIT_TTL_MS, 16]
    );
    // It covers the docking it paid for, without a payment row's help.
    await app.prisma.berthPayment.deleteMany({ where: { playerId: pilot.id } });
    const receipt = yardReceipt(pilot, { dockedEntityId: stationId, dockedAtMs });
    assert.equal(await permitRefusal(app.prisma, pilot.id, receipt), null);
    assert.equal(json(await listPermits(pilot)).permits.length, 0);
  });
});

describe('the yard\'s services wait on the berth', () => {
  test('every docked service at the yard is refused 402 berth_fee_unpaid until the docking is paid for', async () => {
    const pilot = await newPilot('BerthGate');
    await setCredits(pilot, 100_000);
    const receipt = yardReceipt(pilot);
    const offer = signedOffer(pilot);
    const atOrigin = receiptAtOrigin(pilot, offer, { dockableKind: SHIPYARD, wealth: Wealth.WEALTH_THRIVING });
    const requests = [
      ['upgrade', 'POST', '/ship/upgrade', { componentType: 'SENSORS', targetTier: 2, dockedReceipt: receipt }],
      ['repair', 'POST', '/ship/repair', { dockedReceipt: receipt }],
      ['crew board', 'POST', '/game/crew/board', { dockedReceipt: receipt }],
      ['inn stay', 'POST', '/game/captain/rest', { dockedReceipt: receipt }],
      ['trait', 'POST', '/game/captain/trait', { traitId: TRAIT_IDS[0], dockedReceipt: receipt }],
      ['doctrine', 'POST', '/game/captain/doctrine', { retiredCaptainId: randomUUID(), active: true, dockedReceipt: receipt }],
      ['colors', 'POST', '/game/factions/colors', { factionId: null, dockedReceipt: receipt }],
      ['export clearance', 'POST', '/game/cargo/clear-export', { dockedReceipt: receipt }],
      ['intel terminal', 'GET', `/game/intel/pool?receipt=${encodeURIComponent(JSON.stringify(receipt))}`, undefined],
      ['mission accept', 'POST', '/game/missions/accept', { offer, dockedReceipt: atOrigin }]
    ];
    for (const [label, method, url, payload] of requests) {
      const docked = label === 'mission accept' ? atOrigin : receipt;
      assertUnpaid(await call(pilot, method, url, payload), docked, label);
    }
    assert.equal(await credits(pilot), 100_000);

    // Paid, the same docking does business: the board opens and the yard's workshop looks the ship over.
    assert.equal((await pay(pilot, receipt)).statusCode, 200);
    const opened = await board(pilot, receipt);
    assert.equal(opened.statusCode, 200, opened.body);
    const repair = await call(pilot, 'POST', '/ship/repair', { dockedReceipt: receipt });
    assert.equal(repair.statusCode, 409, repair.body);
    assert.equal(json(repair).code, 'nothing_to_repair');
  });

  test('a permit covers re-docking at the same yard within its hour, and no other yard or pilot', async () => {
    const pilot = await newPilot('BerthRedock');
    await setCredits(pilot, 2000);
    const first = yardReceipt(pilot, { dockedAtMs: Date.now() - 40 * MIN });
    assert.equal(json(await pay(pilot, first)).charged_credits, 500);

    // Undocked and docked at the same yard again within the hour: the permit covers the new docking.
    const redock = yardReceipt(pilot, { dockedEntityId: first.dockedEntityId });
    assert.equal(json(await status(pilot, redock)).paid, true);
    assert.equal((await board(pilot, redock)).statusCode, 200);
    const free = json(await pay(pilot, redock));
    assert.deepEqual([free.charged_credits, free.replayed, free.berth.docked_at_ms], [0, true, first.dockedAtMs]);
    assert.equal(await credits(pilot), 1500);

    // Another yard, and another pilot at this one, are not covered.
    const otherYard = yardReceipt(pilot);
    assertUnpaid(await board(pilot, otherYard), otherYard, 'another yard');
    const stranger = await newPilot('BerthStranger');
    const theirs = yardReceipt(stranger, { dockedEntityId: first.dockedEntityId });
    assertUnpaid(await board(stranger, theirs), theirs, 'another pilot');

    // A docking that completes after the permit expired owes a new berth.
    await expireAt(pilot, Date.now() - MIN);
    const late = yardReceipt(pilot, { dockedEntityId: first.dockedEntityId });
    assert.equal(json(await status(pilot, late)).paid, false);
    assertUnpaid(await board(pilot, late), late, 'a docking past the hour');
    const again = json(await pay(pilot, late));
    assert.deepEqual([again.charged_credits, again.replayed, again.berth.docked_at_ms], [500, false, late.dockedAtMs]);
    assert.equal(await credits(pilot), 1000);
    assert.equal((await permitRows(pilot)).length, 2);
  });

  test('a broke pilot can still sell cargo at the yard, then pay the berth with the proceeds', async () => {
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

    const paid = await pay(pilot, receipt);
    assert.equal(paid.statusCode, 200, paid.body);
    assert.deepEqual([json(paid).charged_credits, json(paid).credits], [500, 500]);
  });
});
