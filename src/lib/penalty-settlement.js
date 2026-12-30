import { CUSTOMS_FLAG_MS, MINING_VIOLATION_REPUTATION } from '../config/regulation.js';
import { applyCustomsSeizure } from './customs.js';
import { buildEnforcementProjection } from './enforcement-projection.js';
import { LEDGER_REASONS, adjustReputation } from './reputation.js';
import { lockActiveShip, lockPilot } from './ship.js';
import { EnforcementProjection } from './contracts/penalty.js';
import { SETTLEMENT_TRANSACTION } from '../config/database.js';

// Runs `run` (one settlement transaction) once more when it lost a race on a unique key.
export const retryOnUniqueViolation = async (run) => {
  try {
    return await run();
  } catch (err) {
    if (err?.code !== 'P2002') throw err;
    return run(); // A concurrent transaction won a nonce; replay its committed result.
  }
};

// Inside `tx`: lockActiveShip for `playerId`, or null for a pilot that does not exist.
export async function lockedShipForPlayer(tx, playerId) {
  // Before the read, so a player reset cannot delete the pilot between it and the ship's lock.
  await lockPilot(tx, playerId);
  const player = await tx.player.findUnique({ where: { id: playerId }, select: { callsign: true } });
  if (!player) return null;
  return lockActiveShip(tx, { sub: playerId, callsign: player.callsign });
}

// Inside `tx`, holding the pilot's lock: raises the authority revision, stores and signs the projection at it, and
// passes the revision to `source.update` so the settled record keeps it. Returns `{ authorityRevision, projection }`.
export async function recordAuthorityUpdate(tx, fastify, playerId, source, nowMs) {
  const player = await tx.player.update({
    where: { id: playerId },
    data: { authorityRevision: { increment: 1 }, authorityNotBeforeMs: BigInt(nowMs) },
    select: { authorityRevision: true }
  });
  const projection = await buildEnforcementProjection(tx, playerId, { nowMs, revision: player.authorityRevision });
  const signedProjection = fastify.signEnforcementProjection(projection);
  const payload = Buffer.from(EnforcementProjection.encode(signedProjection).finish());
  await tx.authorityProjection.create({ data: { playerId, authorityRevision: player.authorityRevision, payload } });
  await source.update(player.authorityRevision);
  return { authorityRevision: player.authorityRevision, projection: signedProjection };
}

// A duplicate returns a fresh complete view signed at the committed revision, never the stored payload:
// stored payloads can hold standings in the wrong unit, and backfilled pre-delivery rows have none.
export async function projectionForDuplicate(tx, fastify, playerId, authorityRevision, nowMs, minNotBeforeMs) {
  return fastify.signEnforcementProjection(
    await buildEnforcementProjection(tx, playerId, { nowMs, revision: authorityRevision, minNotBeforeMs })
  );
}

/** Shared customs settlement for the public compatibility relay and the private consumer. */
export async function settleCustomsSeizure({ prisma, fastify, playerId, claim, nowMs = Date.now() }) {
  return retryOnUniqueViolation(() => prisma.$transaction(async (tx) => {
    const ship = await lockedShipForPlayer(tx, playerId);
    if (!ship) return { failure: { status: 404, body: { error: 'Pilot does not exist.', code: 'pilot_not_found' } } };
    const outcome = await applyCustomsSeizure(tx, { playerId, ship, claim, nowMs });
    if (outcome.failure) return outcome;
    const nonce = Buffer.from(claim.nonce, 'base64').toString('hex');
    if (outcome.replayed) {
      const row = await tx.customsSeizure.findUnique({ where: { playerId_nonce: { playerId, nonce } }, select: { authorityRevision: true } });
      const authorityRevision = row?.authorityRevision ?? 0n;
      return { ...outcome, authorityRevision, projection: await projectionForDuplicate(tx, fastify, playerId, authorityRevision, nowMs) };
    }
    const authority = await recordAuthorityUpdate(tx, fastify, playerId, {
      update: (authorityRevision) => tx.customsSeizure.update({ where: { playerId_nonce: { playerId, nonce } }, data: { authorityRevision } })
    }, nowMs);
    return { ...outcome, ...authority };
  }, SETTLEMENT_TRANSACTION));
}

/**
 * Inside `tx`, holding the pilot's lock: the session token's customs citation (Player.customsFlaggedUntil and
 * customsFlaggedFactionId) for a citation by `factionId` running until `flaggedUntilMs`. One already over at `nowMs`
 * changes nothing; one that overlaps a running citation keeps the later end, and a running citation by another faction
 * makes the flag cite the pilot with every faction (a null faction). The signed enforcement projection lists each
 * citation by itself; this is the single flag the token carries.
 */
export async function flagForCustoms(tx, playerId, factionId, flaggedUntilMs, nowMs) {
  if (flaggedUntilMs <= nowMs) return;
  const current = await tx.player.findUnique({ where: { id: playerId }, select: { customsFlaggedUntil: true, customsFlaggedFactionId: true } });
  const currentUntilMs = current?.customsFlaggedUntil?.getTime() ?? 0;
  const running = currentUntilMs > nowMs;
  const nextUntilMs = Math.max(flaggedUntilMs, currentUntilMs);
  const flaggedFactionId = running && current.customsFlaggedFactionId !== factionId ? null : factionId;
  await tx.player.update({
    where: { id: playerId },
    data: { customsFlaggedFactionId: flaggedFactionId, customsFlaggedUntil: new Date(nextUntilMs) }
  });
}

/** Shared mining-violation settlement for the public compatibility relay and the private consumer. */
export async function settleMiningViolation({ prisma, fastify, playerId, notice, nowMs = Date.now() }) {
  return retryOnUniqueViolation(() => prisma.$transaction(async (tx) => {
    const ship = await lockedShipForPlayer(tx, playerId);
    if (!ship) return { failure: { status: 404, body: { error: 'Pilot does not exist.', code: 'pilot_not_found' } } };
    const nonce = Buffer.from(notice.nonce, 'base64').toString('hex');
    const previous = await tx.miningViolation.findUnique({ where: { playerId_nonce: { playerId, nonce } } });
    if (previous) {
      const authorityRevision = previous.authorityRevision ?? 0n;
      return { ship, row: previous, replayed: true, authorityRevision, projection: await projectionForDuplicate(tx, fastify, playerId, authorityRevision, nowMs) };
    }
    const factionId = notice.controllingFactionId;
    const before = ship.factions[factionId];
    const after = await adjustReputation(tx, playerId, factionId, MINING_VIOLATION_REPUTATION, { reason: LEDGER_REASONS.MINING_VIOLATION });
    // A citation starts when the engine observed the violation, never when a queued delivery
    // happens to arrive. That makes delayed facts unable to extend or resurrect a penalty.
    const flaggedUntilMs = Number(notice.issuedAtMs) + CUSTOMS_FLAG_MS;
    const flaggedUntil = new Date(flaggedUntilMs);
    await flagForCustoms(tx, playerId, factionId, flaggedUntilMs, nowMs);
    const row = await tx.miningViolation.create({
      data: {
        playerId, nonce, systemH3: notice.systemH3, factionId, issuedAtMs: BigInt(notice.issuedAtMs),
        reputationChange: after - before, flaggedUntil
      }
    });
    const authority = await recordAuthorityUpdate(tx, fastify, playerId, {
      update: (authorityRevision) => tx.miningViolation.update({ where: { playerId_nonce: { playerId, nonce } }, data: { authorityRevision } })
    }, nowMs);
    return { ship, row, replayed: false, ...authority };
  }, SETTLEMENT_TRANSACTION));
}
