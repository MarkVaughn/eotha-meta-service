// Assessed customs fines (eotha-contracts 1.57.0, the README's "What is owed" and "Customs fines and settling by hail").
// The fine of a tier 3 or 4 capture is owed (a CustomsFine row) instead of taken. The pilot pays it in full with POST
// /game/customs/settle, which ends the station's customs lockout at once, or leaves it: every payout then pays what is
// owed first (changeCredits in src/lib/credits.js), oldest fine first. This module keeps the rows and the lockouts; it
// never changes a balance, so src/lib/credits.js can use it.
import { COMBAT_LOCKOUT_TIER } from '../config/combat.js';

// The capture tiers whose fine is assessed: the armed boardings.
export const ASSESSED_FINE_MIN_TIER = 3;

const OLDEST_FIRST = [{ seizedAtMs: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }];

/** `db` is the Prisma client or an open transaction. The pilot's fines with credits still owed, oldest first; `where` narrows them. */
export const unpaidFines = (db, playerId, where = {}) =>
  db.customsFine.findMany({ where: { playerId, owedCredits: { gt: 0 }, ...where }, orderBy: OLDEST_FIRST });

/** Whether the pilot owes anything. `db` is the Prisma client or an open transaction. */
export const owesFines = async (db, playerId) =>
  Boolean(await db.customsFine.findFirst({ where: { playerId, owedCredits: { gt: 0 } }, select: { id: true } }));

/**
 * The fines a settlement at `stationId`, governed by `factionId` ("" for an independent station), pays: the pilot's
 * unpaid fines of that station and, when there is a faction, of every station of it. A fine assessed at an independent
 * station is paid only there. Inside a transaction holding the pilot's lock.
 */
export const finesPayableAt = (tx, playerId, stationId, factionId) =>
  unpaidFines(tx, playerId, { OR: [{ stationId }, ...(factionId ? [{ factionId }] : [])] });

/** How `credits` pay `fines` (as unpaidFines orders them), each in turn until the credits run out: `[{ fine, paid }]`. */
export function planFinePayments(fines, credits) {
  const payments = [];
  let left = credits;
  for (const fine of fines) {
    if (left <= 0) break;
    const paid = Math.min(left, fine.owedCredits);
    payments.push({ fine, paid });
    left -= paid;
  }
  return payments;
}

/** Inside `tx`, holding the pilot's lock: records the fine of the capture `claim` (camelCase, verified) as owed. */
export const assessFine = (tx, playerId, claim, nonce, fineCredits) => tx.customsFine.create({
  data: {
    playerId,
    nonce,
    stationId: claim.stationEntityId.toLowerCase(),
    factionId: claim.controllingFactionId,
    captureTier: claim.captureTier,
    fineCredits,
    owedCredits: fineCredits,
    seizedAtMs: BigInt(claim.seizedAtMs)
  }
});

/**
 * Inside `tx`, holding the pilot's lock: ends the customs lockout of each of `stationIds` still running at `nowMs`,
 * and returns the stations it ended one at. The part of a lockout a combat crime holds (StationLockout.crimeUntil)
 * runs to its own end, so a station barred only by that is left alone.
 */
export async function endCustomsLockouts(tx, playerId, stationIds, nowMs) {
  const ended = [];
  for (const stationId of new Set(stationIds)) {
    const where = { playerId_stationId: { playerId, stationId } };
    const row = await tx.stationLockout.findUnique({ where });
    if (!row || row.until.getTime() <= nowMs) continue;
    const crimeUntilMs = row.crimeUntil?.getTime() ?? 0;
    if (crimeUntilMs >= row.until.getTime()) continue;
    if (crimeUntilMs > nowMs) {
      await tx.stationLockout.update({ where, data: { until: row.crimeUntil, tier: COMBAT_LOCKOUT_TIER } });
    } else {
      await tx.stationLockout.delete({ where });
    }
    ended.push(stationId);
  }
  return ended;
}

/**
 * Inside `tx`, holding the pilot's lock: takes each payment (planFinePayments) off what its fine owes, and ends the
 * customs lockout of every station that is left with no unpaid fine. The credits are the caller's to take. Returns
 * `{ paidStationIds, endedLockouts }`: the stations a fine was paid off at, and those whose lockout ended early.
 */
export async function applyFinePayments(tx, playerId, payments, nowMs) {
  const paidStationIds = new Set();
  for (const { fine, paid } of payments) {
    const owedCredits = fine.owedCredits - paid;
    await tx.customsFine.update({
      where: { id: fine.id },
      data: { owedCredits, ...(owedCredits === 0 && { paidAt: new Date(nowMs) }) }
    });
    if (owedCredits === 0) paidStationIds.add(fine.stationId);
  }
  const cleared = [];
  for (const stationId of paidStationIds) {
    const owing = await tx.customsFine.findFirst({ where: { playerId, stationId, owedCredits: { gt: 0 } }, select: { id: true } });
    if (!owing) cleared.push(stationId);
  }
  return { paidStationIds: [...paidStationIds], endedLockouts: await endCustomsLockouts(tx, playerId, cleared, nowMs) };
}

/**
 * `db` is the Prisma client or an open transaction. What the pilot owes, as GET /game/customs/fines lists it: each
 * unpaid fine, oldest first, with the end of the lockout its station still holds at `nowMs` (0 for none).
 */
export async function finesView(db, playerId, nowMs) {
  const fines = await unpaidFines(db, playerId);
  if (fines.length === 0) return [];
  const lockouts = await db.stationLockout.findMany({
    where: { playerId, stationId: { in: fines.map((fine) => fine.stationId) }, until: { gt: new Date(nowMs) } }
  });
  const untilOf = new Map(lockouts.map((lockout) => [lockout.stationId, lockout.until.getTime()]));
  return fines.map((fine) => ({
    station_id: fine.stationId,
    faction_id: fine.factionId,
    capture_tier: fine.captureTier,
    fine_credits: fine.fineCredits,
    owed_credits: fine.owedCredits,
    assessed_at_ms: Number(fine.seizedAtMs),
    lockout_until_ms: untilOf.get(fine.stationId) ?? 0
  }));
}
