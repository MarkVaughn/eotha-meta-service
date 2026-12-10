// Guild shipyard leads (eotha-contracts 1.48.0 "Guild shipyard leads", merc-shipyard design §4.8). A pilot learns where
// a mercenary guild shipyard is in one of two ways, and this service keeps the lead for the pilot for good, once per
// shipyard, whichever way it came (KnownGuildYard):
//   INTEL       bought intel (INTEL_CATEGORY_GUILD_YARD_LEAD): the engine answers the gathered item's voucher with a
//               signed GuildYardLeadClaim (EOTHA_GUILD_YARD_LEAD_V1), which the client relays to
//               POST /game/intel/guild-yard-lead;
//   MERCY_PLEA  beaten pirates trade the location for their lives: the engine signs it into the fight's
//               CombatOutcomeClaim (revealed_guild_yard_id and revealed_guild_yard_h3), settled with the rest of the
//               claim (src/lib/combat-settlement.js).
// A lead grants nothing: the engine still discloses the shipyard only to a pilot in or near its system, and the client
// marks the lead on its own map until then.
import { verify } from 'node:crypto';
import { H3_PATTERN, UUID_PATTERN } from '../config/patterns.js';

export const GUILD_YARD_LEAD_DOMAIN = Buffer.from('EOTHA_GUILD_YARD_LEAD_V1', 'ascii'); // 24 bytes

// How the pilot learned of a shipyard (KnownGuildYard.source).
export const LEAD_SOURCES = Object.freeze({ INTEL: 'INTEL', MERCY_PLEA: 'MERCY_PLEA' });

const SYSTEM_H3 = new RegExp(H3_PATTERN);
const SIGNATURE_BYTES = 64;
// The longest pilot or intel id a relayed claim may carry; the engine's are far shorter.
const MAX_ID_LENGTH = 256;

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

/** Whether `stationId` is a shipyard id as the engine signs it: a lowercase hyphenated UUID. */
export const isYardId = (stationId) => typeof stationId === 'string' && UUID_PATTERN.test(stationId);
/** Whether `systemH3` is a system cell as the engine signs it: 15 characters of lowercase hex. */
export const isYardSystem = (systemH3) => typeof systemH3 === 'string' && SYSTEM_H3.test(systemH3);

/**
 * The canonical bytes the engine signs under EOTHA_GUILD_YARD_LEAD_V1 (eotha-contracts `mission.proto`
 * GuildYardLeadClaim, and the fixed vector of `scripts/check-intel-vector.js`):
 * lp(pilot_id) || lp(station_id) || lp(system_h3) || lp(intel_id) || u64le(issued_at_ms) after the domain. `claim` is
 * in the form leadClaimFromJson returns.
 */
export function canonicalGuildYardLeadPayload(claim) {
  return Buffer.concat([
    GUILD_YARD_LEAD_DOMAIN,
    lenPrefixed(claim.pilotId),
    lenPrefixed(claim.stationId),
    lenPrefixed(claim.systemH3),
    lenPrefixed(claim.intelId),
    u64(claim.issuedAtMs)
  ]);
}

/** Whether the engine's claim key `publicKey` signed `claim`. Never throws. */
export function verifyGuildYardLeadClaim(claim, publicKey) {
  if (!publicKey || claim?.signature?.length !== SIGNATURE_BYTES) return false;
  try {
    return verify(null, canonicalGuildYardLeadPayload(claim), publicKey, claim.signature);
  } catch {
    return false;
  }
}

// A field of a proto-JSON message as camelCase (the client's toJSON) or snake_case names it.
const camel = (key) => key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const field = (raw, snakeKey) => raw[camel(snakeKey)] ?? raw[snakeKey];
const BASE64 = /^[A-Za-z0-9+/_-]*={0,2}$/;

/**
 * A relayed GuildYardLeadClaim (IntelDetailResponse.guild_yard_lead as proto-JSON, camelCase or snake_case; a zero
 * value may be omitted, issued_at_ms may be a decimal string and the signature is base64) in the form this module
 * verifies: `{ pilotId, stationId, systemH3, intelId, issuedAtMs, signature }` with the signature as a Buffer. Null when
 * a field has the wrong shape. Says nothing about the signature or the contract's rules (guildYardLeadProblem).
 */
export function leadClaimFromJson(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value) => (value === undefined || value === null ? '' : typeof value === 'string' && value.length <= MAX_ID_LENGTH ? value : null);
  const pilotId = text(field(raw, 'pilot_id'));
  const stationId = text(field(raw, 'station_id'));
  const systemH3 = text(field(raw, 'system_h3'));
  const intelId = text(field(raw, 'intel_id'));
  const rawIssued = field(raw, 'issued_at_ms') ?? 0;
  const issuedAtMs = typeof rawIssued === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(rawIssued) ? Number(rawIssued) : rawIssued;
  const rawSignature = raw.signature;
  if ([pilotId, stationId, systemH3, intelId].includes(null)) return null;
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) return null;
  if (typeof rawSignature !== 'string' || rawSignature.length > 128 || !BASE64.test(rawSignature)) return null;
  return { pilotId, stationId, systemH3, intelId, issuedAtMs, signature: Buffer.from(rawSignature, 'base64') };
}

/**
 * Why `claim` is not a lead `pilotId` may keep, or null: the verifier rules of the contract, an empty pilot_id or
 * intel_id, a station_id that is not a lowercase hyphenated UUID, a system_h3 that is not 15 characters of lowercase
 * hex, and a pilot_id other than the relaying pilot's. A lead never expires.
 */
export function guildYardLeadProblem(claim, pilotId) {
  if (!claim.pilotId) return 'pilot_id is empty';
  if (claim.pilotId !== pilotId) return 'pilot_id is another pilot\'s';
  if (!claim.intelId) return 'intel_id is empty';
  if (!isYardId(claim.stationId)) return 'station_id is not a lowercase hyphenated UUID';
  if (!isYardSystem(claim.systemH3)) return 'system_h3 is not 15 characters of lowercase hex';
  return null;
}

/**
 * `db` is the Prisma client or an open transaction. Keeps the lead `{ stationId, systemH3, source, sourceRef,
 * learnedAtMs }` for `playerId` unless the pilot already has one to that shipyard, which stands unchanged. Returns
 * `{ lead, isNew }`, `lead` the row the pilot holds for the shipyard.
 */
export async function recordKnownGuildYard(db, playerId, { stationId, systemH3, source, sourceRef, learnedAtMs }) {
  const { count } = await db.knownGuildYard.createMany({
    data: [{ playerId, stationId, systemH3, source, sourceRef, learnedAt: new Date(learnedAtMs) }],
    skipDuplicates: true
  });
  const lead = await db.knownGuildYard.findUnique({ where: { playerId_stationId: { playerId, stationId } } });
  return { lead, isNew: count === 1 };
}

/** `db` is the Prisma client or an open transaction. Every shipyard lead `playerId` holds, the earliest learned first. */
export const knownGuildYardsOf = (db, playerId) =>
  db.knownGuildYard.findMany({ where: { playerId }, orderBy: [{ learnedAt: 'asc' }, { stationId: 'asc' }] });

/** A KnownGuildYard row as this service's routes send it. */
export const leadView = (lead) => ({
  station_id: lead.stationId,
  system_h3: lead.systemH3,
  source: lead.source,
  learned_at_ms: lead.learnedAt.getTime()
});
