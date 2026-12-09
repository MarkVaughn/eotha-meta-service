import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, sign } from 'node:crypto';
import { app, call, closeApp, credits, dockedReceipt, json, newPilot, receiptAtOrigin, rtseKey, setCredits, signedOffer } from './helpers.js';
import { DockableKind, Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import { BERTH_FEE_CREDITS, BERTH_REDOCK_GRACE_MS } from '../src/config/docking.js';
import { TRAIT_IDS } from '../src/config/captain.js';
import { berthRefusal, chargesBerth } from '../src/lib/berth.js';

before(async () => { await app.ready(); });
after(closeApp);

const SHIPYARD = DockableKind.DOCKABLE_KIND_SHIPYARD;
const MIN = 60_000;

// A docking at the mercenary guild's shipyard: the engine signs it as a thriving dock of kind SHIPYARD.
const yardReceipt = (pilot, overrides = {}) =>
  dockedReceipt(pilot, { dockableKind: SHIPYARD, wealth: Wealth.WEALTH_THRIVING, ...overrides });
const pay = (pilot, receipt, extra = {}) => call(pilot, 'POST', '/game/dock/berth', { dockedReceipt: receipt, ...extra });
const status = (pilot, receipt) => call(pilot, 'POST', '/game/dock/berth/status', { dockedReceipt: receipt });
const board = (pilot, receipt) => call(pilot, 'POST', '/game/crew/board', { dockedReceipt: receipt });
const berthRows = (pilot) => app.prisma.berthPayment.findMany({ where: { playerId: pilot.id } });

const assertUnpaid = (res, receipt, label) => {
  assert.equal(res.statusCode, 402, `${label}: ${res.body}`);
  const body = json(res);
  assert.equal(body.code, 'berth_fee_unpaid', label);
  assert.equal(body.fee_credits, BERTH_FEE_CREDITS, label);
  assert.equal(body.station_id, receipt.dockedEntityId, label);
};

// The engine's sale record encoding (eotha-contracts EOTHA_SALE_RECORD_V3), written out here as tests/cargo.test.js does.
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => Buffer.concat([u32(Buffer.byteLength(s)), Buffer.from(s, 'utf8')]);
const id = (uuid) => Buffer.from(uuid.replaceAll('-', ''), 'hex');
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

describe('which docks charge a berth', () => {
  test('only a dock whose receipt signs SHIPYARD charges one', async () => {
    assert.equal(BERTH_FEE_CREDITS, 500);
    assert.equal(BERTH_REDOCK_GRACE_MS, 60 * MIN);
    assert.equal(chargesBerth({ dockableKind: SHIPYARD }), true);
    for (const kind of [DockableKind.DOCKABLE_KIND_UNSPECIFIED, DockableKind.DOCKABLE_KIND_COLONY, DockableKind.DOCKABLE_KIND_TRADING, 99]) {
      assert.equal(chargesBerth({ dockableKind: kind }), false, String(kind));
    }
    const pilot = await newPilot('BerthKinds');
    assert.equal(await berthRefusal(app.prisma, pilot.id, dockedReceipt(pilot)), null);
    assert.equal((await berthRefusal(app.prisma, pilot.id, yardReceipt(pilot))).code, 'berth_fee_unpaid');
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
    const paid = await pay(pilot, receipt);
    assert.equal(paid.statusCode, 409, paid.body);
    assert.equal(json(paid).code, 'berth_not_required');
    assert.equal(await credits(pilot), 1000);
    assert.equal((await board(pilot, receipt)).statusCode, 200);
    assert.deepEqual(await berthRows(pilot), []);
  });
});

describe('POST /game/dock/berth', () => {
  test('needs a current docked receipt for the dock the client names', async () => {
    const pilot = await newPilot('BerthReceipt');
    await setCredits(pilot, 1000);
    const missing = await call(pilot, 'POST', '/game/dock/berth', {});
    assert.equal(missing.statusCode, 403, missing.body);
    assert.equal(json(missing).code, 'docked_receipt_required');
    const receipt = yardReceipt(pilot);
    const wrong = await pay(pilot, receipt, { stationId: randomUUID() });
    assert.equal(wrong.statusCode, 403, wrong.body);
    assert.equal(json(wrong).code, 'docked_receipt_wrong_station');
    const forged = await pay(pilot, { ...receipt, dockableKind: DockableKind.DOCKABLE_KIND_COLONY });
    assert.equal(forged.statusCode, 403, forged.body);
    assert.equal(json(forged).code, 'docked_receipt_invalid');
    const expired = await pay(pilot, yardReceipt(pilot, { dockedAtMs: Date.now() - 20 * MIN, issuedAtMs: Date.now() - 10 * MIN }));
    assert.equal(expired.statusCode, 403, expired.body);
    assert.equal(json(expired).code, 'docked_receipt_expired');
    assert.equal(await credits(pilot), 1000);
    assert.deepEqual(await berthRows(pilot), []);
  });

  test('charges 500 cr once per docking; a replay is answered with the payment, uncharged', async () => {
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
    assert.equal(body.berth.station_id, receipt.dockedEntityId);
    assert.equal(body.berth.docked_at_ms, receipt.dockedAtMs);
    assert.equal(body.berth.fee_credits, 500);
    assert.ok(body.berth.paid_at_ms >= startedAt && body.berth.paid_at_ms <= Date.now());
    assert.equal(body.berth.redock_covered_until_ms, body.berth.paid_at_ms + BERTH_REDOCK_GRACE_MS);
    assert.equal(await credits(pilot), 700);

    const after = json(await status(pilot, receipt));
    assert.deepEqual([after.paid, after.berth], [true, body.berth]);

    const replay = await pay(pilot, receipt);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual([json(replay).charged_credits, json(replay).replayed, json(replay).berth, json(replay).credits], [0, true, body.berth, 700]);
    // A fresh receipt for the same docking is the same docking.
    const reissued = await pay(pilot, yardReceipt(pilot, { dockedEntityId: receipt.dockedEntityId, dockedAtMs: receipt.dockedAtMs }));
    assert.deepEqual([json(reissued).charged_credits, json(reissued).replayed], [0, true]);
    assert.equal(await credits(pilot), 700);
    assert.equal((await berthRows(pilot)).length, 1);
  });

  test('concurrent payments for one docking charge it once', async () => {
    const pilot = await newPilot('BerthRace');
    await setCredits(pilot, 2000);
    const receipt = yardReceipt(pilot);
    const results = await Promise.all([pay(pilot, receipt), pay(pilot, receipt), pay(pilot, receipt)]);
    assert.deepEqual(results.map((res) => res.statusCode), [200, 200, 200]);
    assert.deepEqual(results.map((res) => json(res).charged_credits).sort((a, b) => a - b), [0, 0, 500]);
    assert.equal(await credits(pilot), 1500);
    assert.equal((await berthRows(pilot)).length, 1);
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
    assert.deepEqual(await berthRows(pilot), []);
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
      assert.equal(res.statusCode, 403, res.body);
      assert.equal(json(res).code, 'station_locked_out');
    }
    assert.equal(await credits(pilot), 1000);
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

  test('a berth covers re-docking at the same yard within the hour, and no other yard or pilot', async () => {
    const pilot = await newPilot('BerthRedock');
    await setCredits(pilot, 2000);
    const first = yardReceipt(pilot, { dockedAtMs: Date.now() - 40 * MIN });
    assert.equal(json(await pay(pilot, first)).charged_credits, 500);

    // Undocked and docked at the same yard again within the hour: the payment covers the new docking.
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

    // A docking that begins more than an hour after the payment owes a new berth.
    await app.prisma.berthPayment.updateMany({
      where: { playerId: pilot.id }, data: { paidAt: new Date(Date.now() - BERTH_REDOCK_GRACE_MS - MIN) }
    });
    const late = yardReceipt(pilot, { dockedEntityId: first.dockedEntityId });
    assert.equal(json(await status(pilot, late)).paid, false);
    assertUnpaid(await board(pilot, late), late, 'a docking past the hour');
    const again = json(await pay(pilot, late));
    assert.deepEqual([again.charged_credits, again.replayed, again.berth.docked_at_ms], [500, false, late.dockedAtMs]);
    assert.equal(await credits(pilot), 1000);
    assert.equal((await berthRows(pilot)).length, 2);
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
