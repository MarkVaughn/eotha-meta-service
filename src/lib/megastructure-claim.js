// The engine's `MegastructureTrailClaim` (eotha-contracts 1.87.0, rtse/v1/megastructure.proto): one thing that happened on a
// pilot's trail, signed by the claim key under EOTHA_MEGASTRUCTURE_TRAIL_V1. It arrives in the engine's ship state report
// and from the client (POST /game/megastructures/claim); src/lib/megastructure-trail.js applies it.
import { verify } from 'node:crypto';
import { MEGASTRUCTURE_KINDS, TRAIL_EVENT } from '../config/megastructure.js';
import { H3_PATTERN } from '../config/patterns.js';

export const TRAIL_CLAIM_DOMAIN = Buffer.from('EOTHA_MEGASTRUCTURE_TRAIL_V1', 'utf8'); // 28 bytes

const H3 = new RegExp(H3_PATTERN);
const EVENTS = Object.values(TRAIL_EVENT);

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
const f64 = (value) => {
  const buf = Buffer.alloc(8);
  buf.writeDoubleLE(value);
  return buf;
};
const lp = (value) => {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([u32(bytes.length), bytes]);
};

/**
 * The claim of a relayed body or a decoded protobuf message, in the one form this service handles: every signed field
 * present (an omitted one its zero value), `issuedAtMs` a number and `signature` a Buffer.
 */
export function trailClaimFrom(raw) {
  return {
    pilotId: raw.pilotId ?? '',
    kind: raw.kind ?? 0,
    regionH3: raw.regionH3 ?? '',
    event: raw.event ?? 0,
    sourceRef: raw.sourceRef ?? '',
    cellH3: raw.cellH3 ?? '',
    systemH3: raw.systemH3 ?? '',
    bearingSystemH3: raw.bearingSystemH3 ?? '',
    bearingLatitude: raw.bearingLatitude ?? 0,
    bearingLongitude: raw.bearingLongitude ?? 0,
    bearingDeg: raw.bearingDeg ?? 0,
    evidenceChancePct: raw.evidenceChancePct ?? 0,
    evidenceGuaranteedTry: raw.evidenceGuaranteedTry ?? 0,
    issuedAtMs: Number(raw.issuedAtMs ?? 0),
    text: raw.text ?? '',
    signature: typeof raw.signature === 'string' ? Buffer.from(raw.signature, 'base64') : Buffer.from(raw.signature ?? [])
  };
}

/** The signed bytes of `claim` (trailClaimFrom): every field but the signature, in field order, `text` only when set. */
export const canonicalTrailClaimPayload = (claim) => Buffer.concat([
  TRAIL_CLAIM_DOMAIN,
  lp(claim.pilotId),
  u32(claim.kind),
  lp(claim.regionH3),
  u32(claim.event),
  lp(claim.sourceRef),
  lp(claim.cellH3),
  lp(claim.systemH3),
  lp(claim.bearingSystemH3),
  f64(claim.bearingLatitude),
  f64(claim.bearingLongitude),
  f64(claim.bearingDeg),
  u32(claim.evidenceChancePct),
  u32(claim.evidenceGuaranteedTry),
  u64(claim.issuedAtMs),
  ...(claim.text ? [lp(claim.text)] : [])
]);

// Whether the fields an event uses are set, and every other is its zero value.
function fieldsAgree(claim) {
  const { event } = claim;
  const arrived = event === TRAIL_EVENT.ARRIVED;
  const located = event === TRAIL_EVENT.LOCATED;
  const bearing = event === TRAIL_EVENT.BEARING || located;
  const h3 = (value, used) => (used ? H3.test(value) : value === '');
  if (arrived !== (claim.sourceRef === '')) return false;
  if (!h3(claim.cellH3, event === TRAIL_EVENT.EVIDENCE || bearing)) return false;
  if (!h3(claim.systemH3, located || arrived)) return false;
  if (!h3(claim.bearingSystemH3, bearing)) return false;
  const line = [claim.bearingLatitude, claim.bearingLongitude, claim.bearingDeg];
  if (bearing ? !(line.every(Number.isFinite) && claim.bearingDeg >= 0 && claim.bearingDeg < 360) : line.some((value) => value !== 0)) return false;
  return [claim.evidenceChancePct, claim.evidenceGuaranteedTry]
    .every((value) => (event === TRAIL_EVENT.RUMOUR ? value > 0 : value === 0));
}

/**
 * Whether `claim` (trailClaimFrom) is one the engine signed for `pilotId`, with fields that agree with its event, as the
 * contract has a verifier check them. Never throws.
 */
export function verifyTrailClaim(claim, { pilotId, publicKey }) {
  if (!publicKey || claim.signature.length !== 64) return false;
  if (!claim.pilotId || claim.pilotId !== pilotId) return false;
  if (!MEGASTRUCTURE_KINDS.includes(claim.kind) || !EVENTS.includes(claim.event)) return false;
  if (!H3.test(claim.regionH3) || !Number.isSafeInteger(claim.issuedAtMs) || claim.issuedAtMs < 0) return false;
  if (!fieldsAgree(claim)) return false;
  try {
    return verify(null, canonicalTrailClaimPayload(claim), publicKey, claim.signature);
  } catch {
    return false;
  }
}
