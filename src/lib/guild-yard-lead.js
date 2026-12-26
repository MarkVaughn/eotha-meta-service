// Guild shipyard leads (eotha-contracts 1.48.0 "Guild shipyard leads", merc-shipyard design §4.8). A pilot learns where
// a mercenary guild shipyard is in one of four ways, and this service keeps the lead for the pilot for good, once per
// shipyard, whichever way it came (KnownGuildYard):
//   INTEL       bought intel (INTEL_CATEGORY_GUILD_YARD_LEAD): the engine answers the gathered item's voucher with a
//               signed GuildYardLeadClaim (EOTHA_GUILD_YARD_LEAD_V1), which the client relays to
//               POST /game/intel/guild-yard-lead;
//   RESCUE      a rescued crew's tip (eotha-contracts 1.66.0): the engine signs it as the same GuildYardLeadClaim,
//               relayed to the same route, with an intel_id of `rescue-` and 32 lowercase hex digits;
//   MERCHANT    a greeted merchant's tip (eotha-contracts 1.67.0), told at once or once paid: the same claim again,
//               relayed to the same route, with an intel_id of `merchant-` and 32 lowercase hex digits;
//   MERCY_PLEA  beaten pirates trade the location for their lives: the engine signs it into the fight's
//               CombatOutcomeClaim (revealed_guild_yard_id and revealed_guild_yard_h3), settled with the rest of the
//               claim (src/lib/combat-settlement.js).
// A lead grants nothing: the engine still discloses the shipyard only to a pilot in or near its system, and the client
// marks the lead on its own map until then.
//
// target_tag (1.66.0) is the IntelItem.target_tag of the GUILD_YARD_LEAD item about the shipyard for this pilot, which
// lets the client tell that a sealed item is about a shipyard the pilot already knows. Every source may carry it
// (GuildYardLeadClaim.target_tag, CombatOutcomeClaim.revealed_guild_yard_target_tag). It is not signed: a malformed one
// counts as empty and never fails the lead, and nothing is granted or refused on it.
import { verify } from 'node:crypto';
import { H3_PATTERN, UUID_PATTERN } from '../config/patterns.js';

export const GUILD_YARD_LEAD_DOMAIN = Buffer.from('EOTHA_GUILD_YARD_LEAD_V1', 'ascii'); // 24 bytes

// How the pilot learned of a shipyard (KnownGuildYard.source).
export const LEAD_SOURCES = Object.freeze({ INTEL: 'INTEL', MERCY_PLEA: 'MERCY_PLEA', RESCUE: 'RESCUE', MERCHANT: 'MERCHANT' });

const TARGET_TAG_BYTES = 16;
// 16 bytes are 22 base64 characters, 24 with padding.
const TARGET_TAG_MAX_CHARS = 24;

const RESCUE_INTEL_ID = /^rescue-[0-9a-f]{32}$/;
const MERCHANT_INTEL_ID = /^merchant-[0-9a-f]{32}$/;

/**
 * The source of a relayed GuildYardLeadClaim, told by its intel_id: RESCUE for a rescued crew's tip, MERCHANT for a
 * merchant's, else INTEL.
 */
export const leadSourceOf = (intelId) => {
  if (RESCUE_INTEL_ID.test(intelId)) return LEAD_SOURCES.RESCUE;
  if (MERCHANT_INTEL_ID.test(intelId)) return LEAD_SOURCES.MERCHANT;
  return LEAD_SOURCES.INTEL;
};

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

const BASE64 = /^[A-Za-z0-9+/_-]*={0,2}$/;

const NO_TAG = () => Buffer.alloc(0);

/** A decoded target tag as a Buffer: its 16 bytes, else empty. */
export const targetTagOf = (bytes) => (bytes?.length === TARGET_TAG_BYTES ? Buffer.from(bytes) : NO_TAG());

/** A proto-JSON (base64) target tag as targetTagOf gives it; empty for anything that is not one. Never throws. */
export const targetTagFromJson = (value) =>
  (typeof value === 'string' && value.length <= TARGET_TAG_MAX_CHARS && BASE64.test(value)
    ? targetTagOf(Buffer.from(value, 'base64'))
    : NO_TAG());

/**
 * A relayed GuildYardLeadClaim (IntelDetailResponse.guild_yard_lead as camelCase proto-JSON; a zero value may be
 * omitted, issuedAtMs may be a decimal string and the signature is base64) in the form this module
 * verifies: `{ pilotId, stationId, systemH3, intelId, issuedAtMs, signature, targetTag }` with the signature and the tag
 * as Buffers. Null when a signed field or the signature has the wrong shape; the unsigned targetTag is empty instead
 * (targetTagFromJson). Says nothing about the signature or the contract's rules (guildYardLeadProblem).
 */
export function leadClaimFromJson(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value) => (value === undefined || value === null ? '' : typeof value === 'string' && value.length <= MAX_ID_LENGTH ? value : null);
  const pilotId = text(raw.pilotId);
  const stationId = text(raw.stationId);
  const systemH3 = text(raw.systemH3);
  const intelId = text(raw.intelId);
  const rawIssued = raw.issuedAtMs ?? 0;
  const issuedAtMs = typeof rawIssued === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(rawIssued) ? Number(rawIssued) : rawIssued;
  const rawSignature = raw.signature;
  if ([pilotId, stationId, systemH3, intelId].includes(null)) return null;
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) return null;
  if (typeof rawSignature !== 'string' || rawSignature.length > 128 || !BASE64.test(rawSignature)) return null;
  return { pilotId, stationId, systemH3, intelId, issuedAtMs, signature: Buffer.from(rawSignature, 'base64'), targetTag: targetTagFromJson(raw.targetTag) };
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
 * `db` is the Prisma client or an open transaction. Sets the tag of `playerId`'s lead to `stationId` when there is such a
 * lead and it has none; a stored tag is never replaced, and an empty `targetTag` changes nothing. Creates no lead.
 */
export async function fillGuildYardTag(db, playerId, stationId, targetTag) {
  if (!targetTag?.length) return;
  await db.knownGuildYard.updateMany({ where: { playerId, stationId, targetTag: null }, data: { targetTag } });
}

/**
 * `db` is the Prisma client or an open transaction. Keeps the lead `{ stationId, systemH3, source, sourceRef,
 * learnedAtMs, targetTag }` for `playerId` unless the pilot already has one to that shipyard, which stands unchanged but
 * for an empty tag, which this one fills (fillGuildYardTag). Returns `{ lead, isNew }`, `lead` the row the pilot holds
 * for the shipyard.
 */
export async function recordKnownGuildYard(db, playerId, { stationId, systemH3, source, sourceRef, learnedAtMs, targetTag }) {
  const { count } = await db.knownGuildYard.createMany({
    data: [{ playerId, stationId, systemH3, source, sourceRef, learnedAt: new Date(learnedAtMs), targetTag: targetTag?.length ? targetTag : null }],
    skipDuplicates: true
  });
  if (count === 0) await fillGuildYardTag(db, playerId, stationId, targetTag);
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
  learned_at_ms: lead.learnedAt.getTime(),
  ...(lead.targetTag && { target_tag: Buffer.from(lead.targetTag).toString('base64') })
});
