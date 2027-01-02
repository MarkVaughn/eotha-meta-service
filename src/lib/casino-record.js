// The two signed records of the casino's race (eotha-contracts 1.87.0, rtse/v1/megastructure.proto): the ticket this
// service signs with its voucher key (`CasinoRaceTicket`), and the engine's end of a run (`CasinoRaceClaim`).
import { sign, verify } from 'node:crypto';
import { CasinoRaceOutcome } from './contracts/penalty/eotha/rtse/v1/megastructure.js';
import { DOCKED_ENTITY_ID_PATTERN } from './docked-receipt.js';

export const CASINO_TICKET_DOMAIN = Buffer.from('EOTHA_CASINO_TICKET_V1', 'utf8'); // 22 bytes
export const CASINO_RACE_DOMAIN = Buffer.from('EOTHA_CASINO_RACE_V1', 'utf8'); // 20 bytes

const ENTITY_ID = new RegExp(DOCKED_ENTITY_ID_PATTERN);
const OUTCOMES = Object.values(CasinoRaceOutcome).filter((value) => Number.isInteger(value) && value > 0);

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
const lp = (value) => {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([u32(bytes.length), bytes]);
};
const uuidBytes = (value) => Buffer.from(value.replaceAll('-', ''), 'hex');

/** The signed bytes of a ticket, `fields` as `signRaceTicket` takes them, with the issuer's key id. */
export const canonicalTicketPayload = (ticket) => Buffer.concat([
  CASINO_TICKET_DOMAIN,
  lp(ticket.issuerKeyId),
  lp(ticket.pilotId),
  uuidBytes(ticket.stationEntityId),
  lp(ticket.systemH3),
  u64(ticket.entryFeeCredits),
  u64(ticket.prizeCredits),
  u32(ticket.targetMs),
  u64(ticket.issuedAtMs),
  u64(ticket.expiresAtMs),
  Buffer.from(ticket.nonce)
]);

/**
 * The stored ticket `row` (CasinoRaceTicket) as POST /game/casino/race answers it: snake_case, signed with the voucher key
 * `voucherKey` (`{ keyId, privateKey }`).
 */
export function signRaceTicket(voucherKey, row) {
  const ticket = {
    issuerKeyId: voucherKey.keyId,
    pilotId: row.playerId,
    stationEntityId: row.stationId,
    systemH3: row.systemH3,
    entryFeeCredits: row.entryFeeCredits,
    prizeCredits: row.prizeCredits,
    targetMs: row.targetMs,
    issuedAtMs: row.issuedAt.getTime(),
    expiresAtMs: row.expiresAt.getTime(),
    nonce: Buffer.from(row.nonce)
  };
  return {
    issuer_key_id: ticket.issuerKeyId,
    pilot_id: ticket.pilotId,
    station_entity_id: ticket.stationEntityId,
    system_h3: ticket.systemH3,
    entry_fee_credits: ticket.entryFeeCredits,
    prize_credits: ticket.prizeCredits,
    target_ms: ticket.targetMs,
    issued_at_ms: ticket.issuedAtMs,
    expires_at_ms: ticket.expiresAtMs,
    nonce: ticket.nonce.toString('base64'),
    signature: sign(null, canonicalTicketPayload(ticket), voucherKey.privateKey).toString('base64')
  };
}

const bytesOf = (value) => (typeof value === 'string' ? Buffer.from(value, 'base64') : Buffer.from(value ?? []));

// The station as a lowercase hyphenated UUID, from that (a relayed body) or from its 16 bytes (the protobuf message).
function stationOf(value) {
  if (typeof value === 'string') return ENTITY_ID.test(value) ? value.toLowerCase() : '';
  const hex = Buffer.from(value ?? []).toString('hex');
  return hex.length === 32 ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` : '';
}

/**
 * The race claim of a relayed body or a decoded protobuf message in the one form this service handles: the nonce and
 * signature as Buffers, the station as a UUID and the times as numbers (an omitted one 0).
 */
export function raceClaimFrom(raw) {
  return {
    pilotId: raw.pilotId ?? '',
    ticketNonce: bytesOf(raw.ticketNonce),
    stationEntityId: stationOf(raw.stationEntityId),
    outcome: raw.outcome ?? 0,
    elapsedMs: Number(raw.elapsedMs ?? 0),
    finishedAtMs: Number(raw.finishedAtMs ?? 0),
    signature: bytesOf(raw.signature)
  };
}

export const canonicalRaceClaimPayload = (claim) => Buffer.concat([
  CASINO_RACE_DOMAIN,
  lp(claim.pilotId),
  claim.ticketNonce,
  uuidBytes(claim.stationEntityId),
  u32(claim.outcome),
  u64(claim.elapsedMs),
  u64(claim.finishedAtMs)
]);

/** Whether `claim` (raceClaimFrom) is an end of a run the engine signed for `pilotId`. Never throws. */
export function verifyRaceClaim(claim, { pilotId, publicKey }) {
  if (!publicKey || claim.signature.length !== 64 || claim.ticketNonce.length !== 16) return false;
  if (!claim.pilotId || claim.pilotId !== pilotId || !claim.stationEntityId || !OUTCOMES.includes(claim.outcome)) return false;
  if (!Number.isSafeInteger(claim.elapsedMs) || claim.elapsedMs < 0) return false;
  if (!Number.isSafeInteger(claim.finishedAtMs) || claim.finishedAtMs < 0) return false;
  try {
    return verify(null, canonicalRaceClaimPayload(claim), publicKey, claim.signature);
  } catch {
    return false;
  }
}
