// Engine-delivered cargo losses (eotha-contracts 1.39.0, `CargoLossClaim` in `rtse/v1/simulation.proto` and the README,
// "Engine-delivered cargo losses"). When an NPC takes cargo from a pilot in a leased session (a pirate surrender or
// boarding, the forfeit of a lost fight or, from 1.43.0, a faction patrol's confiscation of poached ore) the engine
// signs a CargoLossClaim and delivers it itself as a PenaltyDelivery of PENALTY_KIND_CARGO_LOSS
// (POST /internal/v1/rtse/penalty-events), so a client that withholds the post-loss CargoManifest, or disconnects,
// keeps nothing. settleCargoLoss applies it in one transaction under the pilot's lock.
import { randomUUID, verify } from 'node:crypto';
import { CARGO_WRITE, applyCargoWrite, bytesToUuid, currentLease, lotsPayload, toStoredLots } from './cargo.js';
import { CargoLossCause } from './contracts/penalty.js';
import {
  lockedShipForPlayer,
  projectionForDuplicate,
  recordAuthorityUpdate,
  retryOnUniqueViolation
} from './penalty-settlement.js';
import { SETTLEMENT_TRANSACTION } from '../config/database.js';

export const CARGO_LOSS_DOMAIN = Buffer.from('EOTHA_CARGO_LOSS_V1', 'ascii'); // 19 bytes

// The causes a claim may carry; UNSPECIFIED and any later value are refused.
const KNOWN_CAUSES = Object.freeze([
  CargoLossCause.CARGO_LOSS_CAUSE_PIRATE_SURRENDER,
  CargoLossCause.CARGO_LOSS_CAUSE_PIRATE_BOARDING,
  CargoLossCause.CARGO_LOSS_CAUSE_COMBAT_DEFEAT,
  CargoLossCause.CARGO_LOSS_CAUSE_PATROL_CONFISCATION // 1.43.0: poached ore a faction patrol took outside a defeat
]);

// What a settlement did to the stored hold, kept as CargoLossLedger.holdOutcome.
export const CARGO_LOSS_HOLD = Object.freeze({
  STORED: 'stored', // the claim passed the fencing rule: `remaining` became the stored hold
  IN_LINEAGE: 'in_lineage', // its lease and session already applied this seq or a later one: the hold already lacks it
  TAKEN: 'taken', // anything else: lots_taken came out of the stored hold, stored under a new lease that fences the rest
  NO_HOLD: 'no_hold' // the pilot has no lease, so no hold to change
});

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
const u64 = (value) => {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
};
const bytes16 = (value, field) => {
  if (value.length !== 16) throw new Error(`${field} must be 16 bytes.`);
  return value;
};

/**
 * The canonical bytes the engine signs under EOTHA_CARGO_LOSS_V1: lp(pilot_id) || lease_id || session_id ||
 * u64le(seq) || remaining || lots_taken || u32le(cause) || cause_id || u64le(occurred_at_ms) || nonce, each list its
 * u32le count then each lot in the CargoManifest V2 layout. `claim` is in the form claimFromProto returns. Throws on a
 * malformed field; verifyCargoLossClaim never does.
 */
export function canonicalCargoLossPayload(claim) {
  return Buffer.concat([
    CARGO_LOSS_DOMAIN,
    lenPrefixed(claim.pilotId),
    bytes16(claim.leaseId, 'leaseId'),
    bytes16(claim.sessionId, 'sessionId'),
    u64(claim.seq),
    lotsPayload(claim.remaining),
    lotsPayload(claim.lotsTaken),
    u32(claim.cause),
    bytes16(claim.causeId, 'causeId'),
    u64(claim.occurredAtMs),
    bytes16(claim.nonce, 'nonce')
  ]);
}

/** Whether the engine's claim key `publicKey` signed `claim`. Never throws. */
export function verifyCargoLossClaim(claim, publicKey) {
  if (!publicKey || claim?.signature?.length !== 64) return false;
  try {
    return verify(null, canonicalCargoLossPayload(claim), publicKey, claim.signature);
  } catch {
    return false;
  }
}

/**
 * Why `claim` can never be settled, or null: the verifier rules of the contract (a lease_id, session_id, cause_id and
 * nonce of exactly 16 bytes, a known cause and a non-empty lots_taken). An empty `remaining` is valid. occurred_at_ms is
 * informational: a claim is never refused for its age or its date.
 */
export function cargoLossClaimProblem(claim) {
  if (claim.leaseId.length !== 16) return 'lease_id is not 16 bytes';
  if (claim.sessionId.length !== 16) return 'session_id is not 16 bytes';
  if (claim.causeId.length !== 16) return 'cause_id is not 16 bytes';
  if (claim.nonce.length !== 16) return 'nonce is not 16 bytes';
  if (!KNOWN_CAUSES.includes(claim.cause)) return 'cause is unspecified or unknown';
  if (claim.lotsTaken.length === 0) return 'lots_taken is empty';
  return null;
}

const lotOf = (lot) => ({
  resourceType: lot.resourceType,
  unitsMilli: lot.unitsMilli,
  grade: lot.grade,
  purityBp: lot.purityBp,
  originSystemH3: lot.originSystemH3,
  originFactionId: lot.originFactionId,
  customsStatus: lot.customsStatus
});

/**
 * A decoded protobuf CargoLossClaim (PenaltyDelivery.cargo_loss) in the form this module settles: bytes as Buffers,
 * seq as its decimal string, occurred_at_ms as a number. Null when occurred_at_ms is past what a number holds exactly.
 */
export function claimFromProto(message) {
  const occurredAtMs = Number(message.occurredAtMs);
  if (!Number.isSafeInteger(occurredAtMs) || occurredAtMs < 0) return null;
  return {
    pilotId: message.pilotId,
    leaseId: Buffer.from(message.leaseId),
    sessionId: Buffer.from(message.sessionId),
    seq: String(message.seq),
    remaining: message.remaining.map(lotOf),
    lotsTaken: message.lotsTaken.map(lotOf),
    cause: message.cause,
    causeId: Buffer.from(message.causeId),
    occurredAtMs,
    nonce: Buffer.from(message.nonce),
    signature: Buffer.from(message.signature)
  };
}

/** The PenaltyDelivery.delivery_id of the engine's delivery of `claim`. */
export const cargoLossDeliveryId = (claim) => `CARGO_LOSS:${claim.pilotId}:${claim.nonce.toString('hex')}`;

// Whether two stored lots have the same grade, purity and provenance (an absent provenance field reads as '').
const sameKind = (a, b) => a.grade === b.grade
  && (a.purity_bp ?? 0) === (b.purity_bp ?? 0)
  && (a.origin_system_h3 ?? '') === (b.origin_system_h3 ?? '')
  && (a.origin_faction_id ?? '') === (b.origin_faction_id ?? '')
  && (a.customs_status ?? '') === (b.customs_status ?? '');

/**
 * The stored hold `stored` with `taken` (both in the stored lot form) taken out, as the contract defines it: for each
 * taken lot in order, its units_milli come out of the stored lots of the same resource_type, first from those that also
 * have its grade, purity_bp and three provenance fields, then from the others, each group in stored order. Never more
 * than there is; a lot this leaves empty is dropped. Does not change its arguments.
 */
export function takeLots(stored, taken) {
  const lots = stored.map((lot) => ({ ...lot }));
  const emptied = new Set();
  for (const take of taken) {
    const sameType = lots.filter((lot) => lot.resource_type === take.resource_type);
    const ordered = [...sameType.filter((lot) => sameKind(lot, take)), ...sameType.filter((lot) => !sameKind(lot, take))];
    let left = take.units_milli;
    for (const lot of ordered) {
      if (left === 0) break;
      const removed = Math.min(lot.units_milli, left);
      if (removed === 0) continue;
      lot.units_milli -= removed;
      left -= removed;
      if (lot.units_milli === 0) emptied.add(lot);
    }
  }
  return lots.filter((lot) => !emptied.has(lot));
}

/**
 * Inside `tx`, holding the pilot's lock: what the claim does to the stored hold. The claim's position passes the cargo
 * fencing rule (applyCargoWrite) first: STORED when `remaining` becomes the hold, IN_LINEAGE when the same lease and
 * session already applied this seq or a later one. Any other answer (a newer lease, another session, a lease this
 * service does not know) takes lots_taken out of the current hold and stores the result under a new lease of the next
 * generation, even when nothing could be taken, so a session that loaded the cargo before the loss can never write it
 * back. A pilot with no lease has no hold. Returns `{ outcome, leaseId }`, the lease that holds the hold afterwards.
 */
async function applyCargoLoss(tx, playerId, claim) {
  const leaseId = bytesToUuid(claim.leaseId);
  const { outcome, lease } = await applyCargoWrite(tx, playerId, {
    leaseId,
    sessionId: bytesToUuid(claim.sessionId),
    seq: claim.seq,
    lots: toStoredLots(claim.remaining)
  });
  if (outcome === CARGO_WRITE.APPLIED) return { outcome: CARGO_LOSS_HOLD.STORED, leaseId: lease.id };
  if (outcome === CARGO_WRITE.IN_LINEAGE) return { outcome: CARGO_LOSS_HOLD.IN_LINEAGE, leaseId: lease.id };

  const current = await currentLease(tx, playerId);
  if (!current) return { outcome: CARGO_LOSS_HOLD.NO_HOLD, leaseId: null };
  const fenced = await tx.cargoLease.create({
    data: {
      id: randomUUID(),
      playerId,
      generation: current.generation + 1,
      lots: takeLots(current.lots, toStoredLots(claim.lotsTaken))
    }
  });
  return { outcome: CARGO_LOSS_HOLD.TAKEN, leaseId: fenced.id };
}

/**
 * Settles an engine-delivered CargoLossClaim (already verified, `claim` as claimFromProto returns it) for `playerId` in
 * one transaction under the pilot's lock. A claim whose nonce, or whose cause_id for this pilot, was already settled
 * writes nothing and is answered as replayed with the first settlement: one encounter, fight or patrol order takes cargo
 * once.
 * Otherwise it applies the claim to the stored hold (applyCargoLoss), records it in CargoLossLedger and raises the
 * pilot's authority revision, so a token issued before it (a cargo lease token included) is no longer admitted.
 *
 * Returns `{ failure }` for a pilot that does not exist, or `{ replayed, ledger, authorityRevision, projection }`.
 */
export async function settleCargoLoss({ prisma, fastify, playerId, claim, nowMs = Date.now() }) {
  const nonce = claim.nonce.toString('hex');
  const causeId = claim.causeId.toString('hex');
  return retryOnUniqueViolation(() => prisma.$transaction(async (tx) => {
    const ship = await lockedShipForPlayer(tx, playerId);
    if (!ship) return { failure: PILOT_NOT_FOUND };

    const previous = await tx.cargoLossLedger.findUnique({ where: { pilotId_nonce: { pilotId: playerId, nonce } } })
      ?? await tx.cargoLossLedger.findUnique({ where: { pilotId_causeId: { pilotId: playerId, causeId } } });
    if (previous) {
      const projection = await projectionForDuplicate(tx, fastify, playerId, previous.authorityRevision, nowMs);
      return { replayed: true, ledger: previous, authorityRevision: previous.authorityRevision, projection };
    }

    const hold = await applyCargoLoss(tx, playerId, claim);
    await tx.cargoLossLedger.create({
      data: {
        pilotId: playerId,
        nonce,
        causeId,
        cause: claim.cause,
        claimLeaseId: bytesToUuid(claim.leaseId),
        claimSeq: BigInt(claim.seq),
        holdOutcome: hold.outcome,
        leaseId: hold.leaseId,
        lotsTaken: toStoredLots(claim.lotsTaken),
        occurredAtMs: BigInt(claim.occurredAtMs),
        settledAt: new Date(nowMs)
      }
    });
    const where = { pilotId_nonce: { pilotId: playerId, nonce } };
    const authority = await recordAuthorityUpdate(tx, fastify, playerId, {
      update: (authorityRevision) => tx.cargoLossLedger.update({ where, data: { authorityRevision } })
    }, nowMs);
    const ledger = await tx.cargoLossLedger.findUnique({ where });
    return { replayed: false, ledger, ...authority };
  }, SETTLEMENT_TRANSACTION));
}
