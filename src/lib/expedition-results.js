// The expedition results this service has recorded for a pilot: every settled AwayTeamClaim (`ExpeditionRecord`) and
// every authentic claim refused for good (`ExpeditionRefusal`). The last of them, by the claim's `completed_at_ms`, is
// what an AwayCrewManifest states (`last_claim_nonce`), which is how the engine knows this service has seen the
// pilot's last expedition before it lets the crew land again (eotha-contracts 1.22.0, `AwayCrewManifest`).

const PROBLEM_MAX_LENGTH = 200;

// The newest row of a table, by the time the engine says the expedition ended. Of two that ended in the same
// millisecond the one recorded first stays the last result.
const newest = (playerId) => ({
  where: { playerId },
  orderBy: [{ completedAt: 'desc' }, { createdAt: 'asc' }],
  select: { nonceHex: true, completedAt: true, createdAt: true }
});

/**
 * The last expedition result recorded for `playerId`, `{ nonceHex, completedAt }`, or null when none is: the settled
 * or refused claim with the latest `completedAt`. Being the latest by the engine's own end time, it is never replaced
 * by an older claim relayed late, nor by a repeat. `db` is the Prisma client or an open transaction.
 */
export async function lastExpeditionResult(db, playerId) {
  const settled = await db.expeditionRecord.findFirst(newest(playerId));
  const refused = await db.expeditionRefusal.findFirst(newest(playerId));
  if (!settled || !refused) return settled ?? refused;
  const byEnd = settled.completedAt.getTime() - refused.completedAt.getTime();
  if (byEnd !== 0) return byEnd > 0 ? settled : refused;
  return settled.createdAt.getTime() <= refused.createdAt.getTime() ? settled : refused;
}

/**
 * Records that the authentic claim `nonceHex` of `playerId`, which ended at `completedAt`, can never be settled
 * because of `problem`, once per nonce and under the pilot's lock. Returns `{ settled }` (the ExpeditionRecord) when
 * that nonce was settled before, else `{ refusal, replayed }`: the ExpeditionRefusal row, and whether it was already
 * there. Nothing of the claim is applied.
 */
export function recordExpeditionRefusal(prisma, { playerId, nonceHex, completedAt, problem }) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${playerId}))`;
    const settled = await tx.expeditionRecord.findUnique({ where: { nonceHex } });
    if (settled) return { settled };
    const existing = await tx.expeditionRefusal.findUnique({ where: { nonceHex } });
    if (existing) return { refusal: existing, replayed: true };
    const refusal = await tx.expeditionRefusal.create({
      data: { playerId, nonceHex, completedAt, problem: problem.slice(0, PROBLEM_MAX_LENGTH) }
    });
    return { refusal, replayed: false };
  });
}
