// Customs bribes the engine delivers itself (eotha-contracts 1.57.0, `CustomsBribeClaim` in `rtse/v1/simulation.proto`
// and the README, "Customs bribes"). When the engine accepts a pilot's bribe at an inspection it signs a
// CustomsBribeClaim and delivers it as a PenaltyDelivery of PENALTY_KIND_CUSTOMS_BRIBE (POST
// /internal/v1/rtse/penalty-events); the client never sees it, so the charge does not depend on the client relaying
// the mission's completion claim. That claim still signs the total paid over the mission (`bribe_paid_credits`), so
// the two share one charge: for a pilot and a mission, with D the sum the settled bribe claims sign and C what the
// settled completion claim signs, max(D, C) is charged in total and each record charges only what it adds to that.
import { verify } from 'node:crypto';
import { SETTLEMENT_TRANSACTION } from '../config/database.js';
import { CREDIT_REASONS } from './credits.js';
import { takeCredits } from './customs.js';
import {
  lockedShipForPlayer,
  projectionForDuplicate,
  recordAuthorityUpdate,
  retryOnUniqueViolation
} from './penalty-settlement.js';

export const CUSTOMS_BRIBE_DOMAIN = Buffer.from('EOTHA_CUSTOMS_BRIBE_V1', 'ascii'); // 22 bytes

const PILOT_NOT_FOUND = Object.freeze({ status: 404, body: { error: 'Pilot does not exist.', code: 'pilot_not_found' } });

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
const uuidOf = (bytes) => {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/**
 * The canonical bytes the engine signs under EOTHA_CUSTOMS_BRIBE_V1: lp(pilot_id) || station_entity_id (16 bytes) ||
 * lp(system_h3) || lp(controlling_faction_id) || lp(mission_id) || u64le(amount_credits) || u64le(paid_at_ms) || nonce
 * (16 bytes), where lp(s) is u32le(len) || utf8(s). `claim` is in the form claimFromProto returns. Throws on a
 * malformed field; verifyCustomsBribeClaim never does.
 */
export function canonicalCustomsBribePayload(claim) {
  if (claim.stationEntityId.length !== 16) throw new Error('station_entity_id must be 16 bytes.');
  if (claim.nonce.length !== 16) throw new Error('nonce must be 16 bytes.');
  return Buffer.concat([
    CUSTOMS_BRIBE_DOMAIN,
    lenPrefixed(claim.pilotId),
    claim.stationEntityId,
    lenPrefixed(claim.systemH3),
    lenPrefixed(claim.controllingFactionId),
    lenPrefixed(claim.missionId),
    u64(claim.amountCredits),
    u64(claim.paidAtMs),
    claim.nonce
  ]);
}

/** Whether the engine's claim key `publicKey` signed `claim`. Never throws. */
export function verifyCustomsBribeClaim(claim, publicKey) {
  if (!publicKey || claim?.signature?.length !== 64) return false;
  try {
    return verify(null, canonicalCustomsBribePayload(claim), publicKey, claim.signature);
  } catch {
    return false;
  }
}

/**
 * Why `claim` can never be settled, or null: the verifier rules of the contract. A station_entity_id and a nonce of
 * exactly 16 bytes and an amount_credits above 0. An empty mission_id and an empty controlling_faction_id are valid
 * signed values, and a claim never expires on a clock, so paid_at_ms is not checked against one.
 */
export function customsBribeClaimProblem(claim) {
  if (claim.nonce.length !== 16) return 'nonce is not 16 bytes';
  if (claim.stationEntityId.length !== 16) return 'station_entity_id is not 16 bytes';
  if (!(claim.amountCredits > 0)) return 'amount_credits is 0';
  return null;
}

/**
 * A decoded protobuf CustomsBribeClaim (PenaltyDelivery.customs_bribe) in the form this module settles: bytes as
 * Buffers, amount_credits and paid_at_ms as numbers. Null when either is past what a number holds exactly.
 */
export function claimFromProto(message) {
  const amountCredits = Number(message.amountCredits);
  const paidAtMs = Number(message.paidAtMs);
  if (![amountCredits, paidAtMs].every((value) => Number.isSafeInteger(value) && value >= 0)) return null;
  return {
    pilotId: message.pilotId,
    stationEntityId: Buffer.from(message.stationEntityId),
    systemH3: message.systemH3,
    controllingFactionId: message.controllingFactionId,
    missionId: message.missionId,
    amountCredits,
    paidAtMs,
    nonce: Buffer.from(message.nonce),
    signature: Buffer.from(message.signature)
  };
}

/** The PenaltyDelivery.delivery_id of the engine's delivery of `claim`. */
export const customsBribeDeliveryId = (claim) => `CUSTOMS_BRIBE:${claim.pilotId}:${claim.nonce.toString('hex')}`;

const max = (a, b) => (a > b ? a : b);

/**
 * What a bribe claim signing `amount` charges under the max(D, C) rule, as a BigInt: `bribesBefore` is D before it
 * (the sum the mission's bribe claims settled so far sign) and `completion` is C (what the settled completion claim
 * signs, 0 until it is settled). All three are amounts the records sign, never what was actually taken.
 */
export const bribeClaimCharge = (bribesBefore, completion, amount) =>
  max(BigInt(bribesBefore) + BigInt(amount), BigInt(completion)) - max(BigInt(bribesBefore), BigInt(completion));

// Inside `tx`: D, the sum the pilot's settled bribe claims for `missionId` sign.
async function settledBribeCredits(tx, playerId, missionId) {
  const sum = await tx.customsBribeLedger.aggregate({ where: { pilotId: playerId, missionId }, _sum: { amountCredits: true } });
  return sum._sum.amountCredits ?? 0n;
}

/**
 * Inside the transaction that holds the pilot's lock: what the completion claim of `missionId`, signing
 * `bribePaidCredits` (C), charges once the mission's settled bribe claims (D) are counted: C above D, and nothing
 * when they cover it.
 */
export async function completionBribeCharge(tx, playerId, missionId, bribePaidCredits) {
  if (!(bribePaidCredits > 0)) return 0;
  const settled = await settledBribeCredits(tx, playerId, missionId);
  return Number(max(BigInt(bribePaidCredits) - settled, 0n));
}

/**
 * Inside the transaction that completes `missionId` and holds the pilot's lock: takes the unpaid rest of the mission's
 * settled bribe claims (what each charged and the balance did not cover) out of `available`, what the pilot got for
 * the mission, oldest claim first. Each part taken is a CUSTOMS_BRIBE credit row under that claim's nonce and is added
 * to its `takenCredits`. What `available` cannot cover is not owed. Returns the credits taken.
 */
export async function collectBribeShortfall(tx, playerId, missionId, available) {
  if (!(available > 0)) return 0;
  const claims = await tx.customsBribeLedger.findMany({
    where: { pilotId: playerId, missionId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
  });
  let collected = 0;
  for (const { id, nonce, chargedCredits, takenCredits } of claims) {
    const rest = chargedCredits - BigInt(takenCredits);
    const wanted = Math.min(Number(rest), available - collected);
    if (wanted <= 0) continue;
    const taken = await takeCredits(tx, playerId, wanted, { reason: CREDIT_REASONS.CUSTOMS_BRIBE, referenceId: nonce });
    if (taken > 0) await tx.customsBribeLedger.update({ where: { id }, data: { takenCredits: { increment: taken } } });
    collected += taken;
  }
  return collected;
}

/**
 * Settles an engine-delivered CustomsBribeClaim (already verified, `claim` as claimFromProto returns it) for `playerId`
 * in one transaction under the pilot's lock. A claim whose nonce was already settled writes nothing and is answered as
 * replayed with the first settlement. Otherwise it takes what the claim charges (bribeClaimCharge; the whole amount for
 * a claim that names no mission) from the balance, down to zero and never below: the inspection is already cleared, so
 * a pilot who cannot pay is never refused. The shortfall is not kept as a debt: only the completion of the claim's
 * mission, if still to come, takes it from that mission's pay (collectBribeShortfall). It records the claim in
 * CustomsBribeLedger and raises the pilot's authority revision.
 *
 * Returns `{ failure }` for a pilot that does not exist, or `{ replayed, ledger, authorityRevision, projection }`.
 */
export async function settleCustomsBribe({ prisma, fastify, playerId, claim, nowMs = Date.now() }) {
  const nonce = claim.nonce.toString('hex');
  const where = { pilotId_nonce: { pilotId: playerId, nonce } };
  return retryOnUniqueViolation(() => prisma.$transaction(async (tx) => {
    const ship = await lockedShipForPlayer(tx, playerId);
    if (!ship) return { failure: PILOT_NOT_FOUND };

    const previous = await tx.customsBribeLedger.findUnique({ where });
    if (previous) {
      const projection = await projectionForDuplicate(tx, fastify, playerId, previous.authorityRevision, nowMs);
      return { replayed: true, ledger: previous, authorityRevision: previous.authorityRevision, projection };
    }

    let charged = BigInt(claim.amountCredits);
    if (claim.missionId) {
      const completed = await tx.completedMission.findUnique({
        where: { playerId_missionId: { playerId, missionId: claim.missionId } }, select: { bribePaidCredits: true }
      });
      charged = bribeClaimCharge(
        await settledBribeCredits(tx, playerId, claim.missionId), completed?.bribePaidCredits ?? 0, claim.amountCredits
      );
    }
    const takenCredits = charged > 0n
      ? await takeCredits(tx, playerId, Number(charged), { reason: CREDIT_REASONS.CUSTOMS_BRIBE, referenceId: nonce })
      : 0;
    await tx.customsBribeLedger.create({
      data: {
        pilotId: playerId,
        nonce,
        missionId: claim.missionId,
        stationEntityId: uuidOf(claim.stationEntityId),
        systemH3: claim.systemH3,
        controllingFactionId: claim.controllingFactionId,
        amountCredits: BigInt(claim.amountCredits),
        chargedCredits: charged,
        takenCredits,
        paidAtMs: BigInt(claim.paidAtMs),
        settledAt: new Date(nowMs)
      }
    });
    const authority = await recordAuthorityUpdate(tx, fastify, playerId, {
      update: (authorityRevision) => tx.customsBribeLedger.update({ where, data: { authorityRevision } })
    }, nowMs);
    const ledger = await tx.customsBribeLedger.findUnique({ where });
    return { replayed: false, ledger, ...authority };
  }, SETTLEMENT_TRANSACTION));
}
