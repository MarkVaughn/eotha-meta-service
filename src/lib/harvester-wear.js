// Harvester wear from high intensity mining (eotha-contracts 1.56.0, `HarvesterWearClaim` in `rtse/v1/simulation.proto`
// and the README, "Harvester levels and high intensity"). The engine accrues the wear, signs a claim of whole percents
// and delivers it itself as a PenaltyDelivery of PENALTY_KIND_HARVESTER_WEAR (POST /internal/v1/rtse/penalty-events);
// the client never sees it. settleHarvesterWear takes it off the installed harvester's healthPct, once per nonce.
import { verify } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { MIN_COMPONENT_HEALTH_PCT } from '../config/customs.js';
import {
  lockedShipForPlayer,
  projectionForDuplicate,
  recordAuthorityUpdate,
  retryOnUniqueViolation
} from './penalty-settlement.js';
import { SETTLEMENT_TRANSACTION } from '../config/database.js';

export const HARVESTER_WEAR_DOMAIN = Buffer.from('EOTHA_HARVESTER_WEAR_V1', 'ascii'); // 23 bytes

// The most wear a claim may name: what HarvesterWearLedger.wearPct (a Postgres integer) holds.
const MAX_WEAR_PCT = 2_147_483_647;

const PILOT_NOT_FOUND = Object.freeze({ status: 404, body: { error: 'Pilot does not exist.', code: 'pilot_not_found' } });

// Waits for the next whole second and returns its start in milliseconds.
async function nextSecond() {
  const startMs = (Math.floor(Date.now() / 1000) + 1) * 1000;
  while (Date.now() < startMs) await setTimeout(startMs - Date.now());
  return startMs;
}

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

/**
 * The canonical bytes the engine signs under EOTHA_HARVESTER_WEAR_V1: lp(pilot_id) || u32le(wear_pct) ||
 * u64le(issued_at_ms) || nonce (16 bytes). `claim` is in the form claimFromProto returns. Throws on a malformed field;
 * verifyHarvesterWearClaim never does.
 */
export function canonicalHarvesterWearPayload(claim) {
  if (claim.nonce.length !== 16) throw new Error('nonce must be 16 bytes.');
  const pilotId = Buffer.from(claim.pilotId, 'utf8');
  return Buffer.concat([HARVESTER_WEAR_DOMAIN, u32(pilotId.length), pilotId, u32(claim.wearPct), u64(claim.issuedAtMs), claim.nonce]);
}

/** Whether the engine's claim key `publicKey` signed `claim`. Never throws. */
export function verifyHarvesterWearClaim(claim, publicKey) {
  if (!publicKey || claim?.signature?.length !== 64) return false;
  try {
    return verify(null, canonicalHarvesterWearPayload(claim), publicKey, claim.signature);
  } catch {
    return false;
  }
}

/**
 * Why `claim` can never be settled, or null: a nonce of exactly 16 bytes and a wear_pct above 0. A claim never expires
 * on a clock, so issued_at_ms is not checked against one.
 */
export function harvesterWearClaimProblem(claim) {
  if (claim.nonce.length !== 16) return 'nonce is not 16 bytes';
  if (!(claim.wearPct > 0)) return 'wear_pct is 0';
  if (claim.wearPct > MAX_WEAR_PCT) return 'wear_pct is past what a ledger row holds';
  return null;
}

/**
 * A decoded protobuf HarvesterWearClaim (PenaltyDelivery.harvester_wear) in the form this module settles: bytes as
 * Buffers, issued_at_ms as a number. Null when issued_at_ms is past what a number holds exactly.
 */
export function claimFromProto(message) {
  const issuedAtMs = Number(message.issuedAtMs);
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) return null;
  return {
    pilotId: message.pilotId,
    wearPct: message.wearPct,
    issuedAtMs,
    nonce: Buffer.from(message.nonce),
    signature: Buffer.from(message.signature)
  };
}

/** The PenaltyDelivery.delivery_id of the engine's delivery of `claim`. */
export const harvesterWearDeliveryId = (claim) => `HARVESTER_WEAR:${claim.pilotId}:${claim.nonce.toString('hex')}`;

/**
 * Settles an engine-delivered HarvesterWearClaim (already verified, `claim` as claimFromProto returns it) for
 * `playerId` in one transaction under the pilot's lock. A claim whose nonce was already settled writes nothing and is
 * answered as replayed with the first settlement. Otherwise it takes wear_pct off the healthPct of the active ship's
 * HARVESTER, never below MIN_COMPONENT_HEALTH_PCT, records it in HarvesterWearLedger and raises the pilot's authority
 * revision, also when the harvester was already at that floor. Its not-before is the first whole second after the lock
 * was taken, and the lock is held until then, so every token from that second on is signed with the wear off.
 *
 * Returns `{ failure }` for a pilot that does not exist, or `{ replayed, ledger, authorityRevision, projection }`.
 */
export async function settleHarvesterWear({ prisma, fastify, playerId, claim }) {
  const nonce = claim.nonce.toString('hex');
  const where = { pilotId_nonce: { pilotId: playerId, nonce } };
  return retryOnUniqueViolation(() => prisma.$transaction(async (tx) => {
    const ship = await lockedShipForPlayer(tx, playerId);
    if (!ship) return { failure: PILOT_NOT_FOUND };

    const previous = await tx.harvesterWearLedger.findUnique({ where });
    if (previous) {
      const projection = await projectionForDuplicate(
        tx, fastify, playerId, previous.authorityRevision, Date.now(), previous.settledAt.getTime()
      );
      return { replayed: true, ledger: previous, authorityRevision: previous.authorityRevision, projection };
    }

    const notBeforeMs = await nextSecond();
    // lockActiveShip gives every ship its harvester.
    const harvester = ship.components.find((c) => c.type === 'HARVESTER');
    const healthAfter = Math.min(harvester.healthPct, Math.max(MIN_COMPONENT_HEALTH_PCT, harvester.healthPct - claim.wearPct));
    if (healthAfter !== harvester.healthPct) {
      await tx.shipComponentRecord.update({ where: { id: harvester.id }, data: { healthPct: healthAfter } });
    }
    await tx.harvesterWearLedger.create({
      data: {
        pilotId: playerId,
        nonce,
        wearPct: claim.wearPct,
        healthBefore: harvester.healthPct,
        healthAfter,
        issuedAtMs: BigInt(claim.issuedAtMs),
        settledAt: new Date(notBeforeMs)
      }
    });
    const authority = await recordAuthorityUpdate(tx, fastify, playerId, {
      update: (authorityRevision) => tx.harvesterWearLedger.update({ where, data: { authorityRevision } })
    }, notBeforeMs);
    const ledger = await tx.harvesterWearLedger.findUnique({ where });
    return { replayed: false, ledger, ...authority };
  }, SETTLEMENT_TRANSACTION));
}
