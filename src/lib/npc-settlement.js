// The signed records of NPC credit ransoms and merchant trade (eotha-contracts `rtse/v1/simulation.proto`): the
// engine's `NpcRansomReceipt` and `NpcTradeRecord`, verified with the claim key, and the `NpcSettlementVoucher` this
// service signs with its voucher key; their layouts and fixed vectors are in `scripts/check-npc-settlement-vector.js`.
// Also the engine's `NpcRescueReward` (1.35.0, vectors in `scripts/check-npc-rescue-vector.js`) and its
// `NpcTipReceipt` (1.67.0, vectors in `scripts/check-npc-settlement-vector.js`).
import { sign, verify } from 'node:crypto';
import { NPC_PAYMENT_WINDOW_MS, NPC_TIP_PAYMENT_WINDOW_MS, NPC_TRADE_SIDE } from '../config/npc.js';
import { isRescueHullTier } from '../config/rescue.js';
import { CARGO_MAX_LOTS } from '../config/cargo.js';
import { H3_PATTERN } from '../config/patterns.js';
import { cargoLotSchema, lotsPayload, uuidBytes } from './cargo.js';
import { DOCKED_ENTITY_ID_PATTERN, NONCE_B64_PATTERN, SIGNATURE_B64_PATTERN } from './docked-receipt.js';

export const NPC_RANSOM_DOMAIN = Buffer.from('EOTHA_NPC_RANSOM_V1', 'utf8'); // 19 bytes
export const NPC_TRADE_DOMAIN = Buffer.from('EOTHA_NPC_TRADE_V1', 'utf8'); // 18 bytes
export const NPC_SETTLEMENT_DOMAIN = Buffer.from('EOTHA_NPC_SETTLEMENT_V1', 'utf8'); // 23 bytes
export const NPC_RESCUE_DOMAIN = Buffer.from('EOTHA_NPC_RESCUE_V1', 'utf8'); // 19 bytes
export const NPC_TIP_DOMAIN = Buffer.from('EOTHA_NPC_TIP_V1', 'utf8'); // 16 bytes

const lenPrefixed = (value) => {
  const bytes = Buffer.from(value, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(bytes.length);
  return Buffer.concat([len, bytes]);
};
const u32 = (value) => {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value);
  return buf;
};
const u64 = (value) => {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
};
const bytes16 = (value, field) => {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== 16) throw new Error(`${field} must be 16 bytes.`);
  return bytes;
};

// `receipt` carries { pilotId, encounterId (UUID spelling of the 16 bytes), systemH3, amountCredits, issuedAtMs,
// expiresAtMs, nonce (base64, 16 bytes) }. Throws on a malformed field.
export function canonicalRansomPayload(receipt) {
  return Buffer.concat([
    NPC_RANSOM_DOMAIN,
    lenPrefixed(receipt.pilotId),
    uuidBytes(receipt.encounterId),
    lenPrefixed(receipt.systemH3),
    u64(receipt.amountCredits),
    u64(receipt.issuedAtMs),
    u64(receipt.expiresAtMs),
    bytes16(receipt.nonce, 'nonce')
  ]);
}

// `record` carries { pilotId, tradeId, merchantEntityId (UUID spellings), systemH3, side (1 or 2), items,
// totalCredits, issuedAtMs, expiresAtMs, nonce (base64, 16 bytes), leaseId, sessionId (UUID spellings), seq,
// remaining }. Throws on a malformed field.
export function canonicalTradePayload(record) {
  return Buffer.concat([
    NPC_TRADE_DOMAIN,
    lenPrefixed(record.pilotId),
    uuidBytes(record.tradeId),
    uuidBytes(record.merchantEntityId),
    lenPrefixed(record.systemH3),
    u32(record.side),
    lotsPayload(record.items),
    u64(record.totalCredits),
    u64(record.issuedAtMs),
    u64(record.expiresAtMs),
    bytes16(record.nonce, 'nonce'),
    uuidBytes(record.leaseId),
    uuidBytes(record.sessionId),
    u64(record.seq),
    lotsPayload(record.remaining)
  ]);
}

// `reward` carries { pilotId, rescueId, merchantEntityId (UUID spellings of the 16 bytes), systemH3, merchantFaction,
// merchantHullTier, credits, giftItems, issuedAtMs, nonce (base64, 16 bytes) }. Throws on a malformed field.
export function canonicalRescuePayload(reward) {
  return Buffer.concat([
    NPC_RESCUE_DOMAIN,
    lenPrefixed(reward.pilotId),
    uuidBytes(reward.rescueId),
    uuidBytes(reward.merchantEntityId),
    lenPrefixed(reward.systemH3),
    lenPrefixed(reward.merchantFaction),
    u32(reward.merchantHullTier),
    u64(reward.credits),
    lotsPayload(reward.giftItems),
    u64(reward.issuedAtMs),
    bytes16(reward.nonce, 'nonce')
  ]);
}

// `receipt` carries { pilotId, amountCredits, issuedAtMs, expiresAtMs, nonce (base64, 16 bytes) }. Throws on a
// malformed field.
export function canonicalTipPayload(receipt) {
  return Buffer.concat([
    NPC_TIP_DOMAIN,
    lenPrefixed(receipt.pilotId),
    u64(receipt.amountCredits),
    u64(receipt.issuedAtMs),
    u64(receipt.expiresAtMs),
    bytes16(receipt.nonce, 'nonce')
  ]);
}

// `voucher` carries { issuerKeyId, pilotId, kind, receiptNonce (16 bytes), amountCredits, settledAtMs }.
export function canonicalSettlementPayload(voucher) {
  if (voucher.receiptNonce.length !== 16) throw new Error('receiptNonce must be 16 bytes.');
  return Buffer.concat([
    NPC_SETTLEMENT_DOMAIN,
    lenPrefixed(voucher.issuerKeyId),
    lenPrefixed(voucher.pilotId),
    u32(voucher.kind),
    voucher.receiptNonce,
    u64(voucher.amountCredits),
    u64(voucher.settledAtMs)
  ]);
}

function verifySigned(record, publicKey, payload) {
  if (!publicKey || typeof record?.signature !== 'string') return false;
  const sig = Buffer.from(record.signature, 'base64');
  if (sig.length !== 64) return false;
  try {
    return verify(null, payload(record), publicKey, sig);
  } catch {
    return false;
  }
}

// Whether the engine signed `receipt` and it keeps the contract's bounds: an amount above 0 and a payment window of
// exactly NPC_PAYMENT_WINDOW_MS. Says nothing about whether that window is still open. Never throws.
export const verifyRansomReceipt = (receipt, publicKey) =>
  verifySigned(receipt, publicKey, canonicalRansomPayload) &&
  receipt.amountCredits > 0 &&
  receipt.expiresAtMs === receipt.issuedAtMs + NPC_PAYMENT_WINDOW_MS;

// The same for a tip receipt, whose payment window is NPC_TIP_PAYMENT_WINDOW_MS. Never throws.
export const verifyTipReceipt = (receipt, publicKey) =>
  verifySigned(receipt, publicKey, canonicalTipPayload) &&
  receipt.amountCredits > 0 &&
  receipt.expiresAtMs === receipt.issuedAtMs + NPC_TIP_PAYMENT_WINDOW_MS;

// The same for a trade record (`side` already normalised to its number): a total above 0, a side of BUY or SELL, and
// an expiry of the payment window on a BUY and 0 on a SELL. Never throws.
export const verifyTradeRecord = (record, publicKey) =>
  verifySigned(record, publicKey, canonicalTradePayload) &&
  record.totalCredits > 0 &&
  Object.values(NPC_TRADE_SIDE).includes(record.side) &&
  record.expiresAtMs === (record.side === NPC_TRADE_SIDE.BUY ? record.issuedAtMs + NPC_PAYMENT_WINDOW_MS : 0);

// The same for a rescue reward: the contract's rules (a hull tier of 1 to 3, the tiers this service rewards, and
// exactly one of credits above 0 and gift items). Never throws.
export const verifyRescueReward = (reward, publicKey) =>
  verifySigned(reward, publicKey, canonicalRescuePayload) &&
  isRescueHullTier(reward.merchantHullTier) &&
  (reward.credits > 0) !== (reward.giftItems.length > 0);

/**
 * The `NpcSettlementVoucher` of a debit, signed with `voucherKey` (`{ keyId, privateKey }`), in the wire form this
 * service sends its vouchers: the proto field names in snake_case, bytes as base64, `kind` as its number. Ed25519 is
 * deterministic, so a repeat of a settlement rebuilds the identical voucher from the stored row.
 */
export function signSettlementVoucher(voucherKey, { pilotId, kind, receiptNonce, amountCredits, settledAtMs }) {
  const fields = {
    issuerKeyId: voucherKey.keyId,
    pilotId,
    kind,
    receiptNonce: Buffer.from(receiptNonce),
    amountCredits,
    settledAtMs
  };
  return {
    issuer_key_id: fields.issuerKeyId,
    pilot_id: fields.pilotId,
    kind: fields.kind,
    receipt_nonce: fields.receiptNonce.toString('base64'),
    amount_credits: fields.amountCredits,
    settled_at_ms: fields.settledAtMs,
    signature: sign(null, canonicalSettlementPayload(fields), voucherKey.privateKey).toString('base64')
  };
}

const uint = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const uuid = { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN };
const pilotId = { type: 'string', minLength: 1, maxLength: 256 };
const systemH3 = { type: 'string', pattern: H3_PATTERN };
const nonce = { type: 'string', pattern: NONCE_B64_PATTERN };
const signature = { type: 'string', pattern: SIGNATURE_B64_PATTERN };
// Proto-JSON omits an empty repeated field, so a list defaults to empty.
const lots = { type: 'array', maxItems: CARGO_MAX_LOTS, items: cargoLotSchema, default: [] };

// The `rescueReward` of a request body: an `NpcRescueReward` as camelCase proto-JSON. Proto-JSON omits the empty
// faction, the 0 credits of a gift and the empty gift of a credits reward.
export const rescueRewardSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['pilotId', 'rescueId', 'merchantEntityId', 'systemH3', 'merchantHullTier', 'issuedAtMs', 'nonce', 'signature'],
  properties: {
    pilotId, rescueId: uuid, merchantEntityId: uuid, systemH3,
    merchantFaction: { type: 'string', maxLength: 64, default: '' },
    merchantHullTier: { type: 'integer', minimum: 0, maximum: 0xffff_ffff },
    credits: { ...uint, default: 0 }, giftItems: lots, issuedAtMs: uint, nonce, signature
  }
};

// The `ransomReceipt` of a request body: an `NpcRansomReceipt` as camelCase proto-JSON.
export const ransomReceiptSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['pilotId', 'encounterId', 'systemH3', 'amountCredits', 'issuedAtMs', 'expiresAtMs', 'nonce', 'signature'],
  properties: {
    pilotId, encounterId: uuid, systemH3, amountCredits: uint, issuedAtMs: uint, expiresAtMs: uint, nonce, signature
  }
};

// The `tipReceipt` of a request body: an `NpcTipReceipt` as camelCase proto-JSON.
export const tipReceiptSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['pilotId', 'amountCredits', 'issuedAtMs', 'expiresAtMs', 'nonce', 'signature'],
  properties: { pilotId, amountCredits: uint, issuedAtMs: uint, expiresAtMs: uint, nonce, signature }
};

const SIDE_NAMES = Object.freeze({ NPC_TRADE_SIDE_BUY: NPC_TRADE_SIDE.BUY, NPC_TRADE_SIDE_SELL: NPC_TRADE_SIDE.SELL });

// The `tradeRecord` of a request body: an `NpcTradeRecord` as camelCase proto-JSON. `side` may be the enum's name or
// number (see tradeRecordOf); `expiresAtMs` is 0 on a SELL, which proto-JSON omits.
export const tradeRecordSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'pilotId', 'tradeId', 'merchantEntityId', 'systemH3', 'side', 'totalCredits', 'issuedAtMs', 'nonce', 'leaseId',
    'sessionId', 'seq', 'signature'
  ],
  properties: {
    pilotId, tradeId: uuid, merchantEntityId: uuid, systemH3,
    side: { enum: [...Object.values(NPC_TRADE_SIDE), ...Object.keys(SIDE_NAMES)] },
    items: lots, totalCredits: uint, issuedAtMs: uint, expiresAtMs: { ...uint, default: 0 }, nonce,
    leaseId: uuid, sessionId: uuid, seq: uint, remaining: lots, signature
  }
};

// A relayed trade record with `side` as its number.
export const tradeRecordOf = (relayed) => ({ ...relayed, side: SIDE_NAMES[relayed.side] ?? relayed.side });
