import { EnforcementProjection } from './contracts/penalty.js';

const toWireUint64 = (value) => BigInt(value ?? 0).toString();
// The engine compares not-before with a token's `iat`, which is whole seconds, so a token signed later
// in the settlement's second must not read as older. The authority revision still fences older tokens.
const floorToSecondMs = (value) => (BigInt(value ?? 0) / 1000n) * 1000n;

/**
 * Builds the complete, sorted meta-owned enforcement view. Station lockouts are stored by station
 * in the existing model; their station ids occupy the contract's legacy `faction_id` slot so the
 * RTSE keeps the already-established station-scoped enforcement semantics. A combat crime's docking
 * lockout (CombatLedger) is a whole faction's: it follows the station lockouts as one entry per
 * faction, named by its faction id and ending with the latest of that faction's lockouts. Customs
 * citations are the mining violations' and then the combat crimes', each listed by itself.
 */
export async function buildEnforcementProjection(db, playerId, { nowMs = Date.now(), revision } = {}) {
  const now = new Date(nowMs);
  const player = await db.player.findUnique({
    where: { id: playerId },
    select: { authorityRevision: true, authorityNotBeforeMs: true, activeColorsFactionId: true }
  });
  if (!player) return null;
  const [lockouts, citations, standings, combatLockouts, combatCitations] = await Promise.all([
    db.stationLockout.findMany({ where: { playerId, until: { gt: now } }, orderBy: [{ stationId: 'asc' }, { until: 'asc' }] }),
    db.miningViolation.findMany({ where: { playerId, flaggedUntil: { gt: now } }, orderBy: [{ nonce: 'asc' }, { factionId: 'asc' }, { issuedAtMs: 'asc' }] }),
    db.playerReputation.findMany({ where: { playerId }, orderBy: { factionId: 'asc' } }),
    db.combatLedger.findMany({
      where: { pilotId: playerId, lockoutUntil: { gt: now } },
      select: { lockoutFactionId: true, lockoutUntil: true }
    }),
    db.combatLedger.findMany({
      where: { pilotId: playerId, citationUntil: { gt: now } },
      select: { nonce: true, citationFactionId: true, citationIssuedAtMs: true, citationUntil: true },
      orderBy: { nonce: 'asc' }
    })
  ]);
  const factionLockouts = new Map();
  for (const { lockoutFactionId, lockoutUntil } of combatLockouts) {
    factionLockouts.set(lockoutFactionId, Math.max(factionLockouts.get(lockoutFactionId) ?? 0, lockoutUntil.getTime()));
  }
  return EnforcementProjection.create({
    version: 1,
    pilotId: playerId,
    authorityRevision: toWireUint64(revision ?? player.authorityRevision),
    notBeforeMs: toWireUint64(floorToSecondMs(player.authorityNotBeforeMs)),
    lockouts: [
      ...lockouts.map((lockout) => ({ factionId: lockout.stationId, expiresAtMs: toWireUint64(lockout.until.getTime()) })),
      ...[...factionLockouts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([factionId, untilMs]) => ({ factionId, expiresAtMs: toWireUint64(untilMs) }))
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
