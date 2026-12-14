// Faction patrol penalties (eotha-contracts 1.43.0, `PatrolFineClaim` in `rtse/v1/simulation.proto` and the README,
// "Rival colors enforcement"). When a faction's patrol fines a pilot caught poaching in its rival's colors, or boards a
// pilot (or, while the engine runs no combat, meets a refused border challenge) and costs it standing, the engine signs
// a PatrolFineClaim and delivers it itself as a PenaltyDelivery of PENALTY_KIND_PATROL_FINE
// (POST /internal/v1/rtse/penalty-events); the client never sees it. settlePatrolFine applies it in one transaction
// under the pilot's lock: the fine up to the balance, never beyond it and with no debt, and the standing change.
import { verify } from 'node:crypto';
import { RIVALS } from '../config/factions.js';
import { H3_PATTERN } from '../config/patterns.js';
import { PatrolFineReason } from './contracts/penalty.js';
import { takeCredits } from './customs.js';
import {
  lockedShipForPlayer,
  projectionForDuplicate,
  recordAuthorityUpdate,
  retryOnUniqueViolation
} from './penalty-settlement.js';
import { LEDGER_REASONS, adjustReputation } from './reputation.js';
import { SETTLEMENT_TRANSACTION } from '../config/database.js';
import { CREDIT_REASONS } from './credits.js';

export const PATROL_FINE_DOMAIN = Buffer.from('EOTHA_PATROL_FINE_V1', 'ascii'); // 20 bytes

// The factions a patrol fine may name: those with a rival ("alpha" and "beta"). "gamma" has no rival and no patrol
// that enforces one.
const PATROL_FACTIONS = Object.freeze(RIVALS.flat());
const SYSTEM_H3 = new RegExp(H3_PATTERN);
// The most credits a fine may name: what PatrolFineLedger.fineCredits (a Postgres integer) holds.
const MAX_FINE_CREDITS = 2_147_483_647;

const PILOT_NOT_FOUND = Object.freeze({ status: 404, body: { error: 'Pilot does not exist.', code: 'pilot_not_found' } });

const lenPrefixed = (value) => {
  const bytes = Buffer.from(value, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(bytes.length);
  return Buffer.concat([len, bytes]);
};
const u32 = (value) => {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value);
  return buf;
};
const i32 = (value) => {
  const buf = Buffer.alloc(4);
  buf.writeInt32LE(value);
  return buf;
};
const u64 = (value) => {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
};

/**
 * The canonical bytes the engine signs under EOTHA_PATROL_FINE_V1: lp(pilot_id) || lp(system_h3) || lp(faction_id) ||
 * u32le(fine_credits) || u32le(reason) || i32le(faction_rep_delta) || u64le(issued_at_ms) || nonce (16 bytes). `claim`
 * is in the form claimFromProto returns. Throws on a malformed field; verifyPatrolFineClaim never does.
 */
export function canonicalPatrolFinePayload(claim) {
  if (claim.nonce.length !== 16) throw new Error('nonce must be 16 bytes.');
  return Buffer.concat([
    PATROL_FINE_DOMAIN,
    lenPrefixed(claim.pilotId),
    lenPrefixed(claim.systemH3),
    lenPrefixed(claim.factionId),
    u32(claim.fineCredits),
    u32(claim.reason),
    i32(claim.factionRepDelta),
    u64(claim.issuedAtMs),
    claim.nonce
  ]);
}

/** Whether the engine's claim key `publicKey` signed `claim`. Never throws. */
export function verifyPatrolFineClaim(claim, publicKey) {
  if (!publicKey || claim?.signature?.length !== 64) return false;
  try {
    return verify(null, canonicalPatrolFinePayload(claim), publicKey, claim.signature);
  } catch {
    return false;
  }
}

/**
 * Why `claim` can never be settled, or null: the verifier rules of the contract. A nonce of exactly 16 bytes, a
 * system_h3 that is an H3 cell (15 lowercase hex characters), a faction_id of "alpha" or "beta", a faction_rep_delta of 0 or less, and a known reason: POACHING_IN_RIVAL_COLORS with a
 * fine above 0 (and the standing loss when no other record carries it), any other reason with no fine and a standing
 * loss. issued_at_ms is checked against the clock by the caller.
 */
export function patrolFineClaimProblem(claim) {
  if (claim.nonce.length !== 16) return 'nonce is not 16 bytes';
  if (!SYSTEM_H3.test(claim.systemH3)) return 'system_h3 is not an H3 cell';
  if (!PATROL_FACTIONS.includes(claim.factionId)) return 'faction_id is not a faction with a rival';
  if (claim.factionRepDelta > 0) return 'faction_rep_delta is above 0';
  if (claim.fineCredits > MAX_FINE_CREDITS) return 'fine_credits is past what a ledger row holds';
  switch (claim.reason) {
    case PatrolFineReason.PATROL_FINE_REASON_POACHING_IN_RIVAL_COLORS:
      return claim.fineCredits > 0 ? null : 'a poaching fine of 0';
    case PatrolFineReason.PATROL_FINE_REASON_REFUSED_LEAVE_ORDER:
    case PatrolFineReason.PATROL_FINE_REASON_REFUSED_CHALLENGE:
      if (claim.fineCredits !== 0) return 'a fine on a reason that carries none';
      return claim.factionRepDelta < 0 ? null : 'no standing loss on a reason that carries only one';
    default:
      return 'reason is unspecified or unknown';
  }
}

/**
 * A decoded protobuf PatrolFineClaim (PenaltyDelivery.patrol_fine) in the form this module settles: bytes as Buffers,
 * issued_at_ms as a number. Null when issued_at_ms is past what a number holds exactly.
 */
export function claimFromProto(message) {
  const issuedAtMs = Number(message.issuedAtMs);
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) return null;
  return {
    pilotId: message.pilotId,
    systemH3: message.systemH3,
    factionId: message.factionId,
    fineCredits: message.fineCredits,
    reason: message.reason,
    factionRepDelta: message.factionRepDelta,
    issuedAtMs,
    nonce: Buffer.from(message.nonce),
    signature: Buffer.from(message.signature)
  };
}

/** The PenaltyDelivery.delivery_id of the engine's delivery of `claim`. */
export const patrolFineDeliveryId = (claim) => `PATROL_FINE:${claim.pilotId}:${claim.nonce.toString('hex')}`;

/**
 * Settles an engine-delivered PatrolFineClaim (already verified, `claim` as claimFromProto returns it) for `playerId` in
 * one transaction under the pilot's lock. A claim whose nonce was already settled writes nothing and is answered as
 * replayed with the first settlement. Otherwise it takes fine_credits up to the balance (takeCredits: never beyond it,
 * so never a debt), applies faction_rep_delta to the standing with faction_id, records both in PatrolFineLedger and
 * raises the pilot's authority revision.
 *
 * Returns `{ failure }` for a pilot that does not exist, or `{ replayed, ledger, authorityRevision, projection }`.
 */
export async function settlePatrolFine({ prisma, fastify, playerId, claim, nowMs = Date.now() }) {
  const nonce = claim.nonce.toString('hex');
  const where = { pilotId_nonce: { pilotId: playerId, nonce } };
  return retryOnUniqueViolation(() => prisma.$transaction(async (tx) => {
    const ship = await lockedShipForPlayer(tx, playerId);
    if (!ship) return { failure: PILOT_NOT_FOUND };

    const previous = await tx.patrolFineLedger.findUnique({ where });
    if (previous) {
      const projection = await projectionForDuplicate(tx, fastify, playerId, previous.authorityRevision, nowMs);
      return { replayed: true, ledger: previous, authorityRevision: previous.authorityRevision, projection };
    }

    const chargedCredits = claim.fineCredits > 0 ? await takeCredits(tx, playerId, claim.fineCredits, {
      reason: CREDIT_REASONS.PATROL_FINE, referenceId: nonce
    }) : 0;
    let reputationChange = 0;
    if (claim.factionRepDelta !== 0) {
      const before = await adjustReputation(tx, playerId, claim.factionId, 0);
      const after = await adjustReputation(tx, playerId, claim.factionId, claim.factionRepDelta, { reason: LEDGER_REASONS.PATROL_PENALTY });
      reputationChange = after - before;
    }
    await tx.patrolFineLedger.create({
      data: {
        pilotId: playerId,
        nonce,
        systemH3: claim.systemH3,
        factionId: claim.factionId,
        reason: claim.reason,
        fineCredits: claim.fineCredits,
        chargedCredits,
        reputationChange,
        issuedAtMs: BigInt(claim.issuedAtMs),
        settledAt: new Date(nowMs)
      }
    });
    const authority = await recordAuthorityUpdate(tx, fastify, playerId, {
      update: (authorityRevision) => tx.patrolFineLedger.update({ where, data: { authorityRevision } })
    }, nowMs);
    const ledger = await tx.patrolFineLedger.findUnique({ where });
    return { replayed: false, ledger, ...authority };
  }, SETTLEMENT_TRANSACTION));
}
