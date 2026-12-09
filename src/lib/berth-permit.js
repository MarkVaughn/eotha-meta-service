// The guild shipyard's berth permit (eotha-contracts 1.45.0 `BerthPermit` in `rtse/v1/simulation.proto`): this
// service signs it with its voucher key when a pilot pays the berth fee, and the engine docks the pilot at the yard
// only with it. The layout and fixed vector are in eotha-contracts `scripts/check-berth-permit-vector.js`.
import { createHash, sign } from 'node:crypto';

export const BERTH_PERMIT_DOMAIN = Buffer.from('EOTHA_BERTH_PERMIT_V1', 'utf8'); // 21 bytes

const lenPrefixed = (value) => {
  const bytes = Buffer.from(value, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(bytes.length);
  return Buffer.concat([len, bytes]);
};
const u64 = (value) => {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
};

// The signed bytes: the domain, lp(issuer_key_id), lp(pilot_id), the 16 raw station id bytes, lp(system_h3),
// u64le fee_credits, u64le issued_at_ms, u64le expires_at_ms and the 16 nonce bytes. `permit` carries
// { issuerKeyId, pilotId, stationEntityId (lowercase hyphenated UUID), systemH3, feeCredits, issuedAtMs, expiresAtMs,
// nonce (16 bytes) }. Throws on a malformed station id or nonce.
export function canonicalBerthPermitPayload(permit) {
  const station = Buffer.from(permit.stationEntityId.replaceAll('-', ''), 'hex');
  if (station.length !== 16) throw new Error('stationEntityId must be a 16-byte UUID.');
  if (permit.nonce.length !== 16) throw new Error('nonce must be 16 bytes.');
  return Buffer.concat([
    BERTH_PERMIT_DOMAIN,
    lenPrefixed(permit.issuerKeyId),
    lenPrefixed(permit.pilotId),
    station,
    lenPrefixed(permit.systemH3),
    u64(permit.feeCredits),
    u64(permit.issuedAtMs),
    u64(permit.expiresAtMs),
    permit.nonce
  ]);
}

const CLEARANCE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

// The permit's display string, never a credential and not signed: "BP-" and 4 characters, the i-th being the
// alphabet at (i-th byte of SHA-256(nonce)) mod 36, as a docking code's "DC-" string is derived.
export function berthClearanceCode(nonce) {
  const digest = createHash('sha256').update(nonce).digest();
  return `BP-${Array.from(digest.subarray(0, 4), (byte) => CLEARANCE_ALPHABET[byte % 36]).join('')}`;
}

/**
 * The `BerthPermit` of a `BerthPermit` row, signed with `voucherKey` (`{ keyId, privateKey }`), in the wire form this
 * service sends its vouchers: the proto field names in snake_case, the station as its UUID and bytes as base64.
 * Ed25519 is deterministic, so the permit is rebuilt identically from the row each time it is asked for.
 */
export function signBerthPermit(voucherKey, row) {
  const fields = {
    issuerKeyId: voucherKey.keyId,
    pilotId: row.playerId,
    stationEntityId: row.stationId,
    systemH3: row.systemH3,
    feeCredits: row.feeCredits,
    issuedAtMs: row.issuedAt.getTime(),
    expiresAtMs: row.expiresAt.getTime(),
    nonce: Buffer.from(row.nonce)
  };
  return {
    issuer_key_id: fields.issuerKeyId,
    pilot_id: fields.pilotId,
    station_entity_id: fields.stationEntityId,
    system_h3: fields.systemH3,
    fee_credits: fields.feeCredits,
    issued_at_ms: fields.issuedAtMs,
    expires_at_ms: fields.expiresAtMs,
    nonce: fields.nonce.toString('base64'),
    signature: sign(null, canonicalBerthPermitPayload(fields), voucherKey.privateKey).toString('base64'),
    clearance_code: berthClearanceCode(fields.nonce)
  };
}

/**
 * Whether the engine can dock a pilot with the permit of this row: not one backfilled from a legacy `BerthPayment`,
 * which names no system (the engine refuses a permit for another system) and only covers the gate here.
 */
export const isPresentablePermit = (row) => row.systemH3 !== '';
