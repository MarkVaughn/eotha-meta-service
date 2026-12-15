import { guildLockoutScope } from '../config/guild.js';
import { EnforcementProjection } from './contracts/penalty.js';
import { activeGuildBans } from './guild-ban.js';

const toWireUint64 = (value) => BigInt(value ?? 0).toString();
// The engine compares not-before with a token's `iat`, which is whole seconds, so a token signed later
// in the settlement's second must not read as older. The authority revision still fences older tokens.
const floorToSecondMs = (value) => (BigInt(value ?? 0) / 1000n) * 1000n;

/**
 * Builds the complete, sorted meta-owned enforcement view. Station lockouts, a customs capture's and
 * a combat crime's alike, are stored by station in the existing model; their station ids occupy the
 * contract's legacy `faction_id` slot so the RTSE keeps the already-established station-scoped
 * enforcement semantics. No entry names a faction: a combat crime bars only the stations its claim
 * names (eotha-contracts 1.37.0). A running guild ban (1.47.0) follows them as one "guild:<guild_id>"
 * entry per guild, which bars every shipyard of the guild. Customs citations are the mining violations'
 * and then the combat crimes', each listed by itself.
 */
export async function buildEnforcementProjection(db, playerId, { nowMs = Date.now(), revision, minNotBeforeMs = 0 } = {}) {
  const now = new Date(nowMs);
  const player = await db.player.findUnique({
    where: { id: playerId },
    select: { authorityRevision: true, authorityNotBeforeMs: true, activeColorsFactionId: true }
  });
  if (!player) return null;
  const storedNotBeforeMs = Number(player.authorityNotBeforeMs ?? 0);
  const [lockouts, guildBans, citations, standings, combatCitations] = await Promise.all([
    db.stationLockout.findMany({ where: { playerId, until: { gt: now } }, orderBy: [{ stationId: 'asc' }, { until: 'asc' }] }),
    activeGuildBans(db, playerId, nowMs),
    db.miningViolation.findMany({ where: { playerId, flaggedUntil: { gt: now } }, orderBy: [{ nonce: 'asc' }, { factionId: 'asc' }, { issuedAtMs: 'asc' }] }),
    db.playerReputation.findMany({ where: { playerId }, orderBy: { factionId: 'asc' } }),
    db.combatLedger.findMany({
      where: { pilotId: playerId, citationUntil: { gt: now } },
      select: { nonce: true, citationFactionId: true, citationIssuedAtMs: true, citationUntil: true },
      orderBy: { nonce: 'asc' }
    })
  ]);
  return EnforcementProjection.create({
    version: 1,
    pilotId: playerId,
    authorityRevision: toWireUint64(revision ?? player.authorityRevision),
    notBeforeMs: toWireUint64(floorToSecondMs(Math.max(storedNotBeforeMs, minNotBeforeMs))),
    lockouts: [
      ...lockouts.map((lockout) => ({ factionId: lockout.stationId, expiresAtMs: toWireUint64(lockout.until.getTime()) })),
      ...guildBans.map((ban) => ({ factionId: guildLockoutScope(ban.guildId), expiresAtMs: toWireUint64(ban.until.getTime()) }))
    ],
    customsCitations: [
      ...citations.map((citation) => ({
        citationId: `mining-violation:${citation.nonce}`,
        factionId: citation.factionId,
        issuedAtMs: toWireUint64(citation.issuedAtMs),
        expiresAtMs: toWireUint64(citation.flaggedUntil.getTime())
      })),
      ...combatCitations.map((citation) => ({
        citationId: `combat:${citation.nonce}`,
        factionId: citation.citationFactionId,
        issuedAtMs: toWireUint64(citation.citationIssuedAtMs),
        expiresAtMs: toWireUint64(citation.citationUntil.getTime())
      }))
    ],
    factionEnforcement: standings.map((standing) => ({ factionId: standing.factionId, standingMilli: standing.standing * 1000 })),
    flyingColorsFactionId: player.activeColorsFactionId ?? ''
  });
}
