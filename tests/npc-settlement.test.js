import { test, describe, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, randomBytes, randomUUID, sign, verify } from 'node:crypto';
import {
  VOUCHER_KEY_ID, addCrew, app, call, closeApp, credits, json, loginKey, newPilot, rtseKey, setCredits, voucherPublicKey
} from './helpers.js';
import {
  canonicalRansomPayload,
  canonicalSettlementPayload,
  canonicalTipPayload,
  canonicalTradePayload,
  signSettlementVoucher,
  verifyRansomReceipt,
  verifyTipReceipt,
  verifyTradeRecord
} from '../src/lib/npc-settlement.js';
import { MAX_REWARD_CREDITS } from '../src/config/missions.js';

// The fixed vectors of eotha-contracts `scripts/check-npc-settlement-vector.js` (Ed25519 seed [7; 32]).
const RANSOM_VECTOR =
  '454f5448415f4e50435f52414e534f4d5f56310700000070696c6f742d31333333333333333333333333333333330f000000383832383330383238316666666666dc05000000000000f9464230a101000019954230a1010000abababababababababababababababab';
const RANSOM_SIGNATURE =
  'BxJZrWpllErZ6DzD5uCOrbicmSQzy3tRgooSZWY4BGhB3nZMTYjqeGT3I37YySAPnGXRz1xlzUCKBik762XZCA==';
const SETTLEMENT_VECTOR =
  '454f5448415f4e50435f534554544c454d454e545f56310d000000766f75636865722d6b65792d310700000070696c6f742d3101000000ababababababababababababababababdc0500000000000058514230a1010000';
const SETTLEMENT_SIGNATURE =
  '0HSTPAxPCwvYF5SlCe6KFYYZ0aODnxjDq3QGbbuE8USMYHkpPYmavBdUZen0RyUbM/xscRu/hb3+DG82RmY5AA==';
const TRADE_VECTOR =
  '454f5448415f4e50435f54524144455f56310700000070696c6f742d3144444444444444444444444444444444555555555555555555555555555555550f000000383832383330383238316666666666010000000100000008000000544954414e49554dc409000003000000922200000f0000003838323833303832383166666666660b000000696e646570656e64656e7410000000444f4d45535449435f4f525f465245455800000000000000f9464230a101000019954230a1010000cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd111111111111111111111111111111112222222222222222222222222222222209000000000000000200000007000000464552524954458403000001000000802500000f00000038383238333038323831666666666604000000626574610e0000004558504f52545f434c454152454408000000544954414e49554dc409000003000000922200000f0000003838323833303832383166666666660b000000696e646570656e64656e7410000000444f4d45535449435f4f525f46524545';
const TRADE_SIGNATURE =
  'HK2iGk78RvjzLgdC6zj9d28axFfW5xK4Zk+No7vT1StD05Ccb3iJrjghylivIbFLxdMZHkAhqihqilHx2Wm5Bg==';

const TIP_VECTOR =
  '454f5448415f4e50435f5449505f56310700000070696c6f742d31f401000000000000f9464230a1010000b91b4430a1010000efefefefefefefefefefefefefefefef';
const TIP_SIGNATURE =
  '0FKXsunVME/yznlSPRyoMkJFb/0+2E1Qj2Ol3QjtKge+4ST5do3ykrZHGmlDjtV0T8fLtH9H0menLW/ygg7ICQ==';
const TIP_VOUCHER_VECTOR =
  '454f5448415f4e50435f534554544c454d454e545f56310d000000766f75636865722d6b65792d310700000070696c6f742d3103000000efefefefefefefefefefefefefefefeff40100000000000058514230a1010000';
const TIP_VOUCHER_SIGNATURE =
  'qKp5XNSbWEvEA827R6fn1qgHqeuxaUesssyiOTOGWSUaH/HlOSxsjOAibRHzCw9wrWyHKZjROfTNJD3nyZFwDg==';

const SYSTEM = '8828308281fffff';
const WINDOW_MS = 20_000;
const TIP_WINDOW_MS = 120_000;
const BUY = 1;
const SELL = 2;

const vectorKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
  format: 'der',
  type: 'pkcs8'
});

const BOUGHT = {
  resourceType: 'TITANIUM', unitsMilli: 2500, grade: 3, purityBp: 8850,
  originSystemH3: SYSTEM, originFactionId: 'independent', customsStatus: 'DOMESTIC_OR_FREE'
};
const HELD = {
  resourceType: 'FERRITE', unitsMilli: 900, grade: 1, purityBp: 9600,
  originSystemH3: SYSTEM, originFactionId: 'beta', customsStatus: 'EXPORT_CLEARED'
};

const vectorRansom = () => ({
  pilotId: 'pilot-1',
  encounterId: '33333333-3333-3333-3333-333333333333',
  systemH3: SYSTEM,
  amountCredits: 1500,
  issuedAtMs: 1791811012345,
  expiresAtMs: 1791811032345,
  nonce: Buffer.alloc(16, 0xab).toString('base64')
});
const vectorTrade = () => ({
  pilotId: 'pilot-1',
  tradeId: '44444444-4444-4444-4444-444444444444',
  merchantEntityId: '55555555-5555-5555-5555-555555555555',
  systemH3: SYSTEM,
  side: BUY,
  items: [BOUGHT],
  totalCredits: 88,
  issuedAtMs: 1791811012345,
  expiresAtMs: 1791811032345,
  nonce: Buffer.alloc(16, 0xcd).toString('base64'),
  leaseId: '11111111-1111-1111-1111-111111111111',
  sessionId: '22222222-2222-2222-2222-222222222222',
  seq: 9,
  remaining: [HELD, BOUGHT]
});
const vectorVoucher = () => ({
  issuerKeyId: 'voucher-key-1',
  pilotId: 'pilot-1',
  kind: 1,
  receiptNonce: Buffer.alloc(16, 0xab),
  amountCredits: 1500,
  settledAtMs: 1791811015000
});

const vectorTip = () => ({
  pilotId: 'pilot-1',
  amountCredits: 500,
  issuedAtMs: 1791811012345,
  expiresAtMs: 1791811132345,
  nonce: Buffer.alloc(16, 0xef).toString('base64')
});

// The contract's encoders, written out here rather than imported from src/, so the verifiers and the voucher are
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
const str = (s) => Buffer.concat([u32(Buffer.byteLength(s)), Buffer.from(s, 'utf8')]);
const id = (uuid) => Buffer.from(uuid.replaceAll('-', ''), 'hex');
const lotBytes = (lots) => [
  u32(lots.length),
  ...lots.flatMap((lot) => [
    str(lot.resourceType), u32(lot.unitsMilli), u32(lot.grade), u32(lot.purityBp),
    str(lot.originSystemH3 ?? ''), str(lot.originFactionId ?? ''), str(lot.customsStatus ?? '')
  ])
];
const ransomBytes = (r) =>
  Buffer.concat([
    Buffer.from('EOTHA_NPC_RANSOM_V1', 'ascii'),
    str(r.pilotId), id(r.encounterId), str(r.systemH3), u64(r.amountCredits), u64(r.issuedAtMs), u64(r.expiresAtMs),
    Buffer.from(r.nonce, 'base64')
  ]);
const tradeBytes = (r) =>
  Buffer.concat([
    Buffer.from('EOTHA_NPC_TRADE_V1', 'ascii'),
    str(r.pilotId), id(r.tradeId), id(r.merchantEntityId), str(r.systemH3), u32(r.side), ...lotBytes(r.items),
    u64(r.totalCredits), u64(r.issuedAtMs), u64(r.expiresAtMs), Buffer.from(r.nonce, 'base64'), id(r.leaseId),
    id(r.sessionId), u64(r.seq), ...lotBytes(r.remaining)
  ]);
const tipBytes = (r) =>
  Buffer.concat([
    Buffer.from('EOTHA_NPC_TIP_V1', 'ascii'),
    str(r.pilotId), u64(r.amountCredits), u64(r.issuedAtMs), u64(r.expiresAtMs), Buffer.from(r.nonce, 'base64')
  ]);
const voucherBytes = (v) =>
  Buffer.concat([
    Buffer.from('EOTHA_NPC_SETTLEMENT_V1', 'ascii'),
    str(v.issuer_key_id), str(v.pilot_id), u32(v.kind), Buffer.from(v.receipt_nonce, 'base64'), u64(v.amount_credits),
    u64(v.settled_at_ms)
  ]);

const signed = (fields, bytes, key = rtseKey) => ({ ...fields, signature: sign(null, bytes(fields), key).toString('base64') });
const freshNonce = () => randomBytes(16).toString('base64');

/** A ransom receipt the engine would sign for `pilot` now. */
const ransomFor = (pilot, overrides = {}, key = rtseKey) => {
  const issuedAtMs = overrides.issuedAtMs ?? Date.now();
  return signed({
    pilotId: pilot.id, encounterId: randomUUID(), systemH3: SYSTEM, amountCredits: 1500, issuedAtMs,
    expiresAtMs: issuedAtMs + WINDOW_MS, nonce: freshNonce(), ...overrides
  }, ransomBytes, key);
};

/** A trade record the engine would sign for `pilot` now: by default a purchase of BOUGHT for 88 into an empty hold. */
const tradeFor = (pilot, leaseId, sessionId, seq, overrides = {}, key = rtseKey) => {
  const side = overrides.side ?? BUY;
  const issuedAtMs = overrides.issuedAtMs ?? Date.now();
  return signed({
    pilotId: pilot.id, tradeId: randomUUID(), merchantEntityId: randomUUID(), systemH3: SYSTEM, side, items: [BOUGHT],
    totalCredits: 88, issuedAtMs, expiresAtMs: side === BUY ? issuedAtMs + WINDOW_MS : 0, nonce: freshNonce(), leaseId,
    sessionId, seq, remaining: side === BUY ? [BOUGHT] : [], ...overrides
  }, tradeBytes, key);
};

/** A tip receipt the engine would sign for `pilot` now: a shipyard's price. */
const tipFor = (pilot, overrides = {}, key = rtseKey) => {
  const issuedAtMs = overrides.issuedAtMs ?? Date.now();
  return signed({
    pilotId: pilot.id, amountCredits: 500, issuedAtMs, expiresAtMs: issuedAtMs + TIP_WINDOW_MS, nonce: freshNonce(),
    ...overrides
  }, tipBytes, key);
};

const stored = (lot) => ({
  resource_type: lot.resourceType, units_milli: lot.unitsMilli, grade: lot.grade, purity_bp: lot.purityBp,
  origin_system_h3: lot.originSystemH3, origin_faction_id: lot.originFactionId, customs_status: lot.customsStatus
});

const pay = (pilot, ransomReceipt) => call(pilot, 'POST', '/game/npc/ransom', { ransomReceipt });
const buyTip = (pilot, tipReceipt) => call(pilot, 'POST', '/game/npc/tip', { tipReceipt });
const trade = (pilot, tradeRecord, extra = {}) => call(pilot, 'POST', '/game/npc/trade', { tradeRecord, ...extra });
const lease = async (pilot) => json(await call(pilot, 'POST', '/game/cargo/lease')).cargo.lease_id;
const hold = async (pilot) => json(await call(pilot, 'GET', '/game/cargo')).lots;
const relay = (pilot, leaseId, sessionId, seq, lots) => {
  const manifest = signed({ pilotId: pilot.id, leaseId, sessionId, seq, lots, issuedAtMs: Date.now() }, (m) =>
    Buffer.concat([
      Buffer.from('EOTHA_CARGO_MANIFEST_V2', 'ascii'),
      str(m.pilotId), id(m.leaseId), id(m.sessionId), u64(m.seq), ...lotBytes(m.lots), u64(m.issuedAtMs)
    ]));
  return call(pilot, 'POST', '/game/cargo/manifest', { manifest });
};
const settlements = (pilot) => app.prisma.npcSettlement.count({ where: { playerId: pilot.id } });
const richPilot = async (balance = 5000) => {
  const pilot = await newPilot();
  await setCredits(pilot, balance);
  return pilot;
};
const refused = (res, status, code) => {
  assert.equal(res.statusCode, status, res.body);
  assert.equal(json(res).code, code);
};
const ok = (res) => {
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
};
const assertVoucher = (voucher, { pilot, kind, nonce, amount }) => {
  assert.deepEqual(
    [voucher.issuer_key_id, voucher.pilot_id, voucher.kind, voucher.receipt_nonce, voucher.amount_credits],
    [VOUCHER_KEY_ID, pilot.id, kind, nonce, amount]
  );
  assert.ok(Math.abs(voucher.settled_at_ms - Date.now()) < 5 * 60_000);
  assert.equal(verify(null, voucherBytes(voucher), voucherPublicKey, Buffer.from(voucher.signature, 'base64')), true);
};
// Runs `fn` with this service's clock `ms` ahead.
const later = async (ms, fn) => {
  const now = Date.now.bind(Date);
  const clock = mock.method(Date, 'now', () => now() + ms);
  try {
    return await fn();
  } finally {
    clock.mock.restore();
  }
};

after(closeApp);

describe('NPC record layouts', () => {
  test('payloads and signatures match the eotha-contracts vectors', () => {
    assert.equal(canonicalRansomPayload(vectorRansom()).toString('hex'), RANSOM_VECTOR);
    assert.equal(canonicalTradePayload(vectorTrade()).toString('hex'), TRADE_VECTOR);
    assert.equal(canonicalSettlementPayload(vectorVoucher()).toString('hex'), SETTLEMENT_VECTOR);
    // The test encoders agree, so the route tests below sign the same bytes.
    assert.equal(ransomBytes(vectorRansom()).toString('hex'), RANSOM_VECTOR);
    assert.equal(tradeBytes(vectorTrade()).toString('hex'), TRADE_VECTOR);

    const voucher = signSettlementVoucher({ keyId: 'voucher-key-1', privateKey: vectorKey }, vectorVoucher());
    assert.equal(voucher.signature, SETTLEMENT_SIGNATURE);
    assert.equal(voucherBytes(voucher).toString('hex'), SETTLEMENT_VECTOR);

    const publicKey = createPublicKey(vectorKey);
    assert.equal(verifyRansomReceipt({ ...vectorRansom(), signature: RANSOM_SIGNATURE }, publicKey), true);
    assert.equal(verifyTradeRecord({ ...vectorTrade(), signature: TRADE_SIGNATURE }, publicKey), true);
  });

  test('changing any signed field breaks verification', () => {
    const publicKey = createPublicKey(vectorKey);
    const receipt = { ...vectorRansom(), signature: RANSOM_SIGNATURE };
    for (const change of [
      { pilotId: 'pilot-2' }, { encounterId: '33333333-3333-3333-3333-333333333334' }, { systemH3: '8828308283fffff' },
      { amountCredits: 1 }, { issuedAtMs: 1791811012344 }, { expiresAtMs: 1791811032346 }, { nonce: freshNonce() }
    ]) {
      assert.equal(verifyRansomReceipt({ ...receipt, ...change }, publicKey), false, JSON.stringify(change));
    }
    const record = { ...vectorTrade(), signature: TRADE_SIGNATURE };
    for (const change of [
      { pilotId: 'pilot-2' }, { tradeId: record.merchantEntityId }, { merchantEntityId: record.tradeId },
      { systemH3: '8828308283fffff' }, { side: SELL }, { items: [HELD] }, { totalCredits: 1 }, { issuedAtMs: 1 },
      { expiresAtMs: 0 }, { nonce: freshNonce() }, { leaseId: record.sessionId }, { sessionId: record.leaseId },
      { seq: 10 }, { remaining: [HELD] }
    ]) {
      assert.equal(verifyTradeRecord({ ...record, ...change }, publicKey), false, JSON.stringify(change));
    }
  });

  test('a correctly signed record outside the contract bounds is invalid, and nothing throws', () => {
    const publicKey = createPublicKey(vectorKey);
    for (const change of [{ amountCredits: 0 }, { expiresAtMs: 1791811032346 }]) {
      assert.equal(verifyRansomReceipt(signed({ ...vectorRansom(), ...change }, ransomBytes, vectorKey), publicKey), false);
    }
    for (const change of [{ totalCredits: 0 }, { side: 3 }, { expiresAtMs: 0 }, { side: SELL }]) {
      assert.equal(verifyTradeRecord(signed({ ...vectorTrade(), ...change }, tradeBytes, vectorKey), publicKey), false);
    }
    for (const bad of [undefined, null, {}, { ...vectorRansom(), signature: 'AAAA' }]) {
      assert.equal(verifyRansomReceipt(bad, publicKey), false);
      assert.equal(verifyTradeRecord(bad, publicKey), false);
    }
    assert.equal(verifyRansomReceipt({ ...vectorRansom(), signature: RANSOM_SIGNATURE }, null), false);
  });
});

describe('POST /game/npc/ransom', () => {
  test('debits the ransom once and answers a repeat with the same voucher, even after it expired', async () => {
    const pilot = await richPilot(5000);
    const receipt = ransomFor(pilot);
    const first = ok(await pay(pilot, receipt));
    assert.deepEqual([first.credits, first.replayed], [3500, false]);
    assertVoucher(first.voucher, { pilot, kind: 1, nonce: receipt.nonce, amount: 1500 });

    const again = ok(await later(10 * WINDOW_MS, () => pay(pilot, receipt)));
    assert.deepEqual(again, { voucher: first.voucher, credits: 3500, replayed: true });
    assert.equal(await credits(pilot), 3500);
    assert.equal(await settlements(pilot), 1);
  });

  test('one encounter is debited once, whatever a second receipt for it says', async () => {
    const pilot = await richPilot(5000);
    const receipt = ransomFor(pilot);
    const first = ok(await pay(pilot, receipt));
    const second = ok(await pay(pilot, ransomFor(pilot, { encounterId: receipt.encounterId, amountCredits: 900 })));
    assert.deepEqual(second, { voucher: first.voucher, credits: 3500, replayed: true });
  });

  test('refuses an expired receipt without a debit', async () => {
    const pilot = await richPilot(5000);
    refused(await pay(pilot, ransomFor(pilot, { issuedAtMs: Date.now() - WINDOW_MS - 1000 })), 409, 'npc_payment_expired');
    assert.equal(await credits(pilot), 5000);
    assert.equal(await settlements(pilot), 0);
  });

  test('never takes part of a ransom the balance does not cover', async () => {
    const pilot = await richPilot(1499);
    const receipt = ransomFor(pilot);
    const res = await pay(pilot, receipt);
    refused(res, 402, 'insufficient_credits');
    assert.deepEqual([json(res).cost_credits, json(res).credits], [1500, 1499]);
    refused(await pay(pilot, ransomFor(pilot, { amountCredits: MAX_REWARD_CREDITS + 1 })), 402, 'insufficient_credits');
    assert.equal(await credits(pilot), 1499);
    assert.equal(await settlements(pilot), 0);
    // A refusal is not a settlement: the receipt still pays once there is enough.
    await setCredits(pilot, 1500);
    assert.equal(ok(await pay(pilot, receipt)).credits, 0);
  });

  test('refuses a receipt that is not this pilot\'s engine-signed one', async () => {
    const pilot = await richPilot(5000);
    const other = await richPilot(5000);
    for (const receipt of [
      ransomFor(other),
      ransomFor(pilot, {}, loginKey),
      { ...ransomFor(pilot), amountCredits: 1 },
      ransomFor(pilot, { amountCredits: 0 }),
      ransomFor(pilot, { expiresAtMs: Date.now() + 60_000 })
    ]) {
      refused(await pay(pilot, receipt), 403, 'npc_ransom_receipt_invalid');
    }
    assert.equal((await pay(pilot, { ...ransomFor(pilot), encounterId: 'encounter-1' })).statusCode, 400);
    assert.equal(await credits(pilot), 5000);
    assert.equal(await credits(other), 5000);
  });

  test('concurrent relays debit once, and two encounters never overdraw', async () => {
    const pilot = await richPilot(2000);
    const receipt = ransomFor(pilot);
    const same = (await Promise.all([pay(pilot, receipt), pay(pilot, receipt), pay(pilot, receipt)])).map(ok);
    assert.equal(same.filter((r) => !r.replayed).length, 1);
    assert.equal(new Set(same.map((r) => r.voucher.signature)).size, 1);
    assert.equal(await credits(pilot), 500);

    await setCredits(pilot, 2000);
    const two = await Promise.all([pay(pilot, ransomFor(pilot)), pay(pilot, ransomFor(pilot))]);
    assert.deepEqual(two.map((r) => r.statusCode).sort(), [200, 402]);
    assert.equal(await credits(pilot), 500);
  });

  test('refuses 503 before any debit without the claim key or the voucher key', async () => {
    const pilot = await richPilot(5000);
    const receipt = ransomFor(pilot);
    const { claimKey, intelVoucherKey } = app;
    try {
      app.claimKey = null;
      assert.equal(json(await pay(pilot, receipt)).error, 'CLAIM_KEY_NOT_CONFIGURED');
      app.claimKey = claimKey;
      app.intelVoucherKey = null;
      refused(await pay(pilot, receipt), 503, 'npc_voucher_key_not_configured');
    } finally {
      Object.assign(app, { claimKey, intelVoucherKey });
    }
    assert.equal(await credits(pilot), 5000);
    assert.equal(await settlements(pilot), 0);
  });
});

describe('POST /game/npc/tip', () => {
  const ledger = (pilot) => app.prisma.creditLedger.findMany({
    where: { playerId: pilot.id, reason: 'NPC_TIP' }, select: { amount: true, referenceId: true }
  });

  test('matches the eotha-contracts vectors for the receipt and its voucher', () => {
    assert.equal(canonicalTipPayload(vectorTip()).toString('hex'), TIP_VECTOR);
    assert.equal(tipBytes(vectorTip()).toString('hex'), TIP_VECTOR);
    const publicKey = createPublicKey(vectorKey);
    const receipt = { ...vectorTip(), signature: TIP_SIGNATURE };
    assert.equal(verifyTipReceipt(receipt, publicKey), true);
    for (const change of [
      { pilotId: 'pilot-2' }, { amountCredits: 1 }, { issuedAtMs: 1791811012344 }, { expiresAtMs: 1791811132346 },
      { nonce: freshNonce() }
    ]) {
      assert.equal(verifyTipReceipt({ ...receipt, ...change }, publicKey), false, JSON.stringify(change));
    }

    const voucher = signSettlementVoucher({ keyId: 'voucher-key-1', privateKey: vectorKey }, {
      pilotId: 'pilot-1', kind: 3, receiptNonce: Buffer.alloc(16, 0xef), amountCredits: 500, settledAtMs: 1791811015000
    });
    assert.equal(voucher.signature, TIP_VOUCHER_SIGNATURE);
    assert.equal(voucherBytes(voucher).toString('hex'), TIP_VOUCHER_VECTOR);
  });

  test('debits a tip once, under its own ledger reason', async () => {
    const pilot = await richPilot(5000);
    const receipt = tipFor(pilot);
    const paid = ok(await buyTip(pilot, receipt));
    assert.deepEqual([paid.credits, paid.replayed], [4500, false]);
    assertVoucher(paid.voucher, { pilot, kind: 3, nonce: receipt.nonce, amount: 500 });
    assert.equal(await credits(pilot), 4500);
    assert.equal(await settlements(pilot), 1);
    assert.deepEqual(await ledger(pilot), [{ amount: -500, referenceId: Buffer.from(receipt.nonce, 'base64').toString('hex') }]);
  });

  test('answers a repeat, expired or signed anew under the same nonce, with the same voucher', async () => {
    const pilot = await richPilot(500);
    const receipt = tipFor(pilot);
    const first = ok(await buyTip(pilot, receipt));

    const expired = ok(await later(TIP_WINDOW_MS + 1000, () => buyTip(pilot, receipt)));
    assert.deepEqual(expired, { voucher: first.voucher, credits: 0, replayed: true });
    // A later greeting of the ship, in this engine session or another.
    const anew = ok(await buyTip(pilot, tipFor(pilot, { nonce: receipt.nonce, issuedAtMs: Date.now() + 1 })));
    assert.deepEqual(anew, expired);
    assert.equal(await settlements(pilot), 1);
    assert.equal((await ledger(pilot)).length, 1);
  });

  test('refuses an expired receipt without a debit', async () => {
    const pilot = await richPilot(5000);
    refused(await buyTip(pilot, tipFor(pilot, { issuedAtMs: Date.now() - TIP_WINDOW_MS - 1000 })), 409, 'npc_payment_expired');
    assert.equal(await credits(pilot), 5000);
    assert.equal(await settlements(pilot), 0);
  });

  test('never takes part of a price the balance does not cover', async () => {
    const pilot = await richPilot(499);
    const receipt = tipFor(pilot);
    const res = await buyTip(pilot, receipt);
    refused(res, 402, 'insufficient_credits');
    assert.deepEqual([json(res).cost_credits, json(res).credits], [500, 499]);
    assert.equal(await credits(pilot), 499);
    assert.equal(await settlements(pilot), 0);
    // A refusal is not a settlement: the receipt still pays once there is enough.
    await setCredits(pilot, 500);
    assert.equal(ok(await buyTip(pilot, receipt)).credits, 0);
  });

  test('refuses a receipt that is not this pilot\'s engine-signed one', async () => {
    const pilot = await richPilot(5000);
    const other = await richPilot(5000);
    for (const receipt of [
      tipFor(other),
      tipFor(pilot, {}, loginKey),
      { ...tipFor(pilot), amountCredits: 1 },
      tipFor(pilot, { amountCredits: 0 }),
      tipFor(pilot, { expiresAtMs: Date.now() + 10 * TIP_WINDOW_MS })
    ]) {
      refused(await buyTip(pilot, receipt), 403, 'npc_tip_receipt_invalid');
    }
    assert.equal((await buyTip(pilot, { ...tipFor(pilot), nonce: 'short' })).statusCode, 400);
    assert.equal(await credits(pilot), 5000);
    assert.equal(await credits(other), 5000);
    assert.equal(await settlements(pilot), 0);
  });

  test('does not answer a tip with the voucher of another kind of settlement', async () => {
    const pilot = await richPilot(5000);
    const ransom = ransomFor(pilot);
    ok(await pay(pilot, ransom));
    refused(await buyTip(pilot, tipFor(pilot, { nonce: ransom.nonce })), 409, 'npc_nonce_conflict');
    assert.equal(await credits(pilot), 3500);
  });

  test('concurrent relays debit once', async () => {
    const pilot = await richPilot(1000);
    const receipt = tipFor(pilot);
    const all = (await Promise.all([buyTip(pilot, receipt), buyTip(pilot, receipt), buyTip(pilot, receipt)])).map(ok);
    assert.equal(all.filter((r) => !r.replayed).length, 1);
    assert.equal(new Set(all.map((r) => r.voucher.signature)).size, 1);
    assert.equal(await credits(pilot), 500);
  });

  test('refuses 503 before any debit without the claim key or the voucher key', async () => {
    const pilot = await richPilot(5000);
    const receipt = tipFor(pilot);
    const { claimKey, intelVoucherKey } = app;
    try {
      app.claimKey = null;
      assert.equal(json(await buyTip(pilot, receipt)).error, 'CLAIM_KEY_NOT_CONFIGURED');
      app.claimKey = claimKey;
      app.intelVoucherKey = null;
      refused(await buyTip(pilot, receipt), 503, 'npc_voucher_key_not_configured');
    } finally {
      Object.assign(app, { claimKey, intelVoucherKey });
    }
    assert.equal(await credits(pilot), 5000);
    assert.equal(await settlements(pilot), 0);
  });
});

describe('POST /game/npc/trade, purchase', () => {
  test('debits and stores the hold together, and a repeat gets the same voucher with nothing written', async () => {
    const pilot = await richPilot(100);
    const leaseId = await lease(pilot);
    const session = randomUUID();
    const record = tradeFor(pilot, leaseId, session, 1, { remaining: [HELD, BOUGHT] });
    const first = ok(await trade(pilot, record));
    assert.deepEqual([first.credits, first.replayed], [12, false]);
    assert.deepEqual(first.lots, [stored(HELD), stored(BOUGHT)]);
    assertVoucher(first.voucher, { pilot, kind: 2, nonce: record.nonce, amount: 88 });
    assert.deepEqual(await hold(pilot), [stored(HELD), stored(BOUGHT)]);

    // Even after the window, and after the engine has stored a later hold.
    ok(await relay(pilot, leaseId, session, 2, [HELD]));
    const again = ok(await later(10 * WINDOW_MS, () => trade(pilot, record)));
    assert.deepEqual(again, { voucher: first.voucher, credits: 12, lots: [stored(HELD)], replayed: true });
    assert.equal(await credits(pilot), 12);
    assert.deepEqual(await hold(pilot), [stored(HELD)]);
    assert.equal(await settlements(pilot), 1);
  });

  test('writes nothing when the balance does not cover it', async () => {
    const pilot = await richPilot(87);
    const leaseId = await lease(pilot);
    const record = tradeFor(pilot, leaseId, randomUUID(), 1);
    refused(await trade(pilot, record), 402, 'insufficient_credits');
    assert.equal(await credits(pilot), 87);
    assert.deepEqual(await hold(pilot), []);
    const row = await app.prisma.cargoLease.findUnique({ where: { id: leaseId } });
    assert.deepEqual([row.lastSeq, row.sessionId], [0n, null]);
    assert.equal(await settlements(pilot), 0);
    // The hold write rolled back with the debit, so the same record still applies.
    await setCredits(pilot, 88);
    assert.equal(ok(await trade(pilot, record)).credits, 0);
    assert.deepEqual(await hold(pilot), [stored(BOUGHT)]);
  });

  test('refuses an expired purchase without a debit or a write', async () => {
    const pilot = await richPilot(100);
    const leaseId = await lease(pilot);
    const record = tradeFor(pilot, leaseId, randomUUID(), 1, { issuedAtMs: Date.now() - WINDOW_MS - 1000 });
    refused(await trade(pilot, record), 409, 'npc_payment_expired');
    assert.equal(await credits(pilot), 100);
    assert.deepEqual(await hold(pilot), []);
  });

  test('refuses a purchase that would not write: fenced, another session, in lineage or an unknown lease', async () => {
    const pilot = await richPilot(1000);
    const leaseId = await lease(pilot);
    const session = randomUUID();
    ok(await relay(pilot, leaseId, session, 5, [HELD]));

    refused(await trade(pilot, tradeFor(pilot, leaseId, session, 5)), 409, 'npc_purchase_superseded');
    refused(await trade(pilot, tradeFor(pilot, leaseId, session, 4)), 409, 'npc_purchase_superseded');
    refused(await trade(pilot, tradeFor(pilot, leaseId, randomUUID(), 6)), 409, 'cargo_superseded');
    refused(await trade(pilot, tradeFor(pilot, randomUUID(), session, 6)), 409, 'cargo_lease_unknown');
    await lease(pilot);
    refused(await trade(pilot, tradeFor(pilot, leaseId, session, 6)), 409, 'cargo_superseded');

    assert.equal(await credits(pilot), 1000);
    assert.deepEqual(await hold(pilot), [stored(HELD)]);
    assert.equal(await settlements(pilot), 0);
  });

  test('concurrent relays of one purchase debit once', async () => {
    const pilot = await richPilot(1000);
    const record = tradeFor(pilot, await lease(pilot), randomUUID(), 1);
    const results = (await Promise.all([trade(pilot, record), trade(pilot, record), trade(pilot, record)])).map(ok);
    assert.equal(results.filter((r) => !r.replayed).length, 1);
    assert.equal(await credits(pilot), 912);
    assert.equal(await settlements(pilot), 1);
  });

  test('a nonce settles one thing only', async () => {
    const pilot = await richPilot(5000);
    const receipt = ransomFor(pilot);
    ok(await pay(pilot, receipt));
    const leaseId = await lease(pilot);
    const session = randomUUID();
    refused(await trade(pilot, tradeFor(pilot, leaseId, session, 1, { nonce: receipt.nonce })), 409, 'npc_nonce_conflict');
    refused(
      await trade(pilot, tradeFor(pilot, leaseId, session, 1, { side: SELL, nonce: receipt.nonce })),
      409,
      'npc_nonce_conflict'
    );
    const record = tradeFor(pilot, leaseId, session, 1);
    ok(await trade(pilot, record));
    refused(await pay(pilot, ransomFor(pilot, { nonce: record.nonce })), 409, 'npc_nonce_conflict');
    assert.equal(await credits(pilot), 3412);
  });

  test('refuses another pilot\'s record, a forged one and a missing voucher key', async () => {
    const pilot = await richPilot(1000);
    const other = await richPilot(1000);
    const leaseId = await lease(pilot);
    const session = randomUUID();
    for (const record of [
      tradeFor(other, leaseId, session, 1),
      tradeFor(pilot, leaseId, session, 1, {}, loginKey),
      { ...tradeFor(pilot, leaseId, session, 1), totalCredits: 1 }
    ]) {
      refused(await trade(pilot, record), 403, 'npc_trade_record_invalid');
    }
    const key = app.intelVoucherKey;
    app.intelVoucherKey = null;
    try {
      refused(await trade(pilot, tradeFor(pilot, leaseId, session, 1)), 503, 'npc_voucher_key_not_configured');
    } finally {
      app.intelVoucherKey = key;
    }
    assert.equal(await credits(pilot), 1000);
    assert.deepEqual(await hold(pilot), []);
  });
});

describe('POST /game/npc/trade, sale', () => {
  const sale = (pilot, leaseId, session, seq, overrides = {}) =>
    tradeFor(pilot, leaseId, session, seq, { side: SELL, totalCredits: 1000, remaining: [HELD], ...overrides });

  test('pays once and stores the remaining hold, however old the record is', async () => {
    const pilot = await newPilot();
    const record = sale(pilot, await lease(pilot), randomUUID(), 1, { issuedAtMs: Date.now() - 86_400_000 });
    const first = ok(await trade(pilot, record));
    assert.deepEqual(first, {
      credits: 1000, total_credits: 1000, grossCredits: 1000, crewShareCredits: 0, netCredits: 1000, crewPayouts: [],
      lots: [stored(HELD)], replayed: false
    });
    // A later lease must not let the replay pay again either.
    await lease(pilot);
    const again = ok(await trade(pilot, record));
    assert.deepEqual([again.replayed, again.credits, again.netCredits], [true, 1000, 1000]);
    assert.equal(await credits(pilot), 1000);
    assert.equal(await settlements(pilot), 1);
  });

  test('accepts the proto-JSON spelling of a sale: the side by name, no expiry and no empty lists', async () => {
    const pilot = await newPilot();
    const record = sale(pilot, await lease(pilot), randomUUID(), 1, { remaining: [] });
    const { expiresAtMs, remaining, ...rest } = record;
    assert.equal(ok(await trade(pilot, { ...rest, side: 'NPC_TRADE_SIDE_SELL' })).credits, 1000);
  });

  test('a sale already in its session\'s lineage is paid without a write; a fenced one is refused', async () => {
    const pilot = await newPilot();
    const leaseId = await lease(pilot);
    const session = randomUUID();
    ok(await relay(pilot, leaseId, session, 3, [BOUGHT]));
    const behind = ok(await trade(pilot, sale(pilot, leaseId, session, 2)));
    assert.deepEqual([behind.credits, behind.lots], [1000, [stored(BOUGHT)]]);

    refused(await trade(pilot, sale(pilot, leaseId, randomUUID(), 4)), 409, 'cargo_superseded');
    await lease(pilot);
    refused(await trade(pilot, sale(pilot, leaseId, session, 4)), 409, 'cargo_superseded');
    refused(await trade(pilot, sale(pilot, randomUUID(), session, 4)), 409, 'cargo_lease_unknown');
    assert.equal(await credits(pilot), 1000);
    assert.deepEqual(await hold(pilot), [stored(BOUGHT)]);
  });

  test('shares the proceeds with the crew at once, and a replay reports the same split', async () => {
    const pilot = await newPilot();
    await addCrew(pilot, { crewClass: 'CHEF', rank: 'NOVICE', wageShareBp: 500 });
    const leaseId = await lease(pilot);
    const session = randomUUID();
    const record = sale(pilot, leaseId, session, 1);
    const body = ok(await trade(pilot, record));
    assert.deepEqual([body.grossCredits, body.crewShareCredits, body.netCredits], [1000, 50, 950]);
    assert.equal(body.crewPayouts.length, 1);
    await app.prisma.crewMember.deleteMany({ where: { playerId: pilot.id } });
    const again = ok(await trade(pilot, record));
    assert.deepEqual([again.grossCredits, again.crewShareCredits, again.netCredits], [1000, 50, 950]);
    assert.equal(await credits(pilot), 950);

    await addCrew(pilot, { crewClass: 'CHEF', rank: 'NOVICE', wageShareBp: 500 });
    const asked = ok(await trade(pilot, sale(pilot, leaseId, session, 2), { deferCrewPay: true }));
    assert.deepEqual([asked.crewShareCredits, asked.netCredits], [50, 950]);
    assert.equal('deferredCrewShareCredits' in asked, false);
    assert.equal(await credits(pilot), 1900);
  });

  test('pays exactly the signed total with a Quartermaster aboard, also on a replay', async () => {
    const pilot = await newPilot();
    await addCrew(pilot, { crewClass: 'QUARTERMASTER', rank: 'MASTER', wageShareBp: 500 });
    const record = sale(pilot, await lease(pilot), randomUUID(), 1);
    for (const body of [ok(await trade(pilot, record)), ok(await trade(pilot, record))]) {
      assert.deepEqual([body.grossCredits, body.crewShareCredits, body.netCredits], [1000, 50, 950]);
      assert.equal('oreSaleBonusCredits' in body, false);
    }
    assert.equal(await credits(pilot), 950);
  });

  test('a sale past the balance limit leaves the hold, and pays once there is room', async () => {
    const pilot = await richPilot(MAX_REWARD_CREDITS - 10);
    const record = sale(pilot, await lease(pilot), randomUUID(), 1);
    refused(await trade(pilot, record), 409, 'credit_overflow');
    assert.deepEqual(await hold(pilot), []);
    assert.equal(await settlements(pilot), 0);
    await setCredits(pilot, 0);
    assert.equal(ok(await trade(pilot, record)).credits, 1000);
    assert.deepEqual(await hold(pilot), [stored(HELD)]);
  });

  test('concurrent relays of one sale pay once, and need no voucher key', async () => {
    const pilot = await newPilot();
    const record = sale(pilot, await lease(pilot), randomUUID(), 1);
    const key = app.intelVoucherKey;
    app.intelVoucherKey = null;
    try {
      const results = (await Promise.all([trade(pilot, record), trade(pilot, record), trade(pilot, record)])).map(ok);
      assert.equal(results.filter((r) => !r.replayed).length, 1);
    } finally {
      app.intelVoucherKey = key;
    }
    assert.equal(await credits(pilot), 1000);
  });
});
