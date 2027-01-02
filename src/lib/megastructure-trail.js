// Megastructure trails (eotha-contracts 1.87.0): applying the engine's trail claims, once each and in any order, and
// paying for the arrival that closes a trail. Both deliveries of a claim come here: the engine's ship state report
// (src/lib/ship-state.js) and the client's relay (src/routes/game/megastructures.js).
import {
  ARRIVAL_CAPTAIN_XP, ARRIVAL_REWARD_CREDITS, MISSION_SOURCE_PREFIX, TRAIL_EVENT
} from '../config/megastructure.js';
import { MAX_REWARD_CREDITS } from '../config/missions.js';
import { awardCaptainXp } from './captain.js';
import { CREDIT_REASONS, changeCredits } from './credits.js';
import { reopenableMission } from './mission-abandon.js';
import { lockActiveShip } from './ship.js';
import { isTrail, journalTrail } from './trail-view.js';

export const CLAIM_RESULT = Object.freeze({
  RECORDED: 'MEGASTRUCTURE_CLAIM_RESULT_RECORDED',
  ALREADY_RECORDED: 'MEGASTRUCTURE_CLAIM_RESULT_ALREADY_RECORDED',
  REJECTED: 'MEGASTRUCTURE_CLAIM_RESULT_REJECTED'
});

// What makes two claims the same thing: one rumour per source, and per structure one outcome per deed, one line and one
// location per system the line was taken from, and one arrival.
function sourceKeyOf({ event, regionH3, sourceRef }) {
  switch (event) {
    case TRAIL_EVENT.RUMOUR: return `rumour:${sourceRef}`;
    case TRAIL_EVENT.EVIDENCE:
    case TRAIL_EVENT.NO_EVIDENCE: return `deed:${regionH3}:${sourceRef}`;
    case TRAIL_EVENT.BEARING: return `bearing:${regionH3}:${sourceRef}`;
    case TRAIL_EVENT.LOCATED: return `located:${regionH3}:${sourceRef}`;
    default: return `arrived:${regionH3}`;
  }
}

const PASSAGE_EVENTS = [TRAIL_EVENT.RUMOUR, TRAIL_EVENT.EVIDENCE, TRAIL_EVENT.NO_EVIDENCE];

// Whether a clue from a passage names a mission the pilot holds or finished. The engine signs it from the mission the
// client presents, which it cannot check was ever accepted.
async function namesHeldMission(tx, playerId, { event, sourceRef }) {
  if (!PASSAGE_EVENTS.includes(event) || !sourceRef.startsWith(MISSION_SOURCE_PREFIX)) return true;
  const missionId = sourceRef.slice(MISSION_SOURCE_PREFIX.length);
  const where = { playerId, missionId };
  return Boolean(await tx.playerMission.findFirst({ where, select: { id: true } })
    ?? await tx.completedMission.findFirst({ where, select: { id: true } })
    ?? await reopenableMission(tx, playerId, missionId));
}

const earliest = (held, ms) => (held === null || ms < held ? ms : held);

// Inside the claim's transaction: pays for the arrival that closed `trail`, once, when a clue had reached the pilot
// before it. Returns `{ credits, captainXp }` as paid, or null.
async function payArrival(tx, user, trail) {
  if (trail.rewardedAt !== null || trail.foundAtMs === null || !isTrail(trail)) return null;
  const playerId = user.sub;
  const ship = await lockActiveShip(tx, user);
  const balance = await changeCredits(tx, playerId, ARRIVAL_REWARD_CREDITS, {
    reason: CREDIT_REASONS.MEGASTRUCTURE_ARRIVAL,
    referenceId: trail.regionH3,
    where: { credits: { lte: MAX_REWARD_CREDITS - ARRIVAL_REWARD_CREDITS } }
  });
  // A balance at the limit is not paid, and the trail stays unpaid rather than paid with nothing.
  if (balance === null) return null;
  const { xpGained } = await awardCaptainXp(tx, ship.captain, ARRIVAL_CAPTAIN_XP, { traits: ship.traits });
  await tx.megastructureTrail.update({
    where: { playerId_regionH3: { playerId, regionH3: trail.regionH3 } },
    data: { rewardCredits: ARRIVAL_REWARD_CREDITS, rewardCaptainXp: xpGained, rewardedAt: new Date() }
  });
  return { credits: ARRIVAL_REWARD_CREDITS, captainXp: xpGained };
}

/**
 * Inside a transaction holding the pilot's lock: applies the verified `claim` (trailClaimFrom) of the pilot `user`
 * (`{ sub, callsign }`). Returns `{ result, creditsAwarded, captainXpAwarded, trail }`: `result` a CLAIM_RESULT, the
 * amounts what this claim's event paid, whether this call applied it or an earlier one did, and `trail` the journal's
 * entry after the claim, absent for a structure found without a trail.
 */
export async function applyTrailClaim(tx, user, claim) {
  const playerId = user.sub;
  const nothing = { creditsAwarded: 0, captainXpAwarded: 0 };
  if (!(await namesHeldMission(tx, playerId, claim))) return { result: CLAIM_RESULT.REJECTED, ...nothing };

  const sourceKey = sourceKeyOf(claim);
  const key = { playerId_sourceKey: { playerId, sourceKey } };
  const applied = await tx.megastructureTrailRecord.findUnique({ where: key });
  const regionH3 = applied?.regionH3 ?? claim.regionH3;
  const where = { playerId_regionH3: { playerId, regionH3 } };

  let record = applied;
  if (!applied) {
    const held = await tx.megastructureTrail.findUnique({ where });
    const issuedAtMs = BigInt(claim.issuedAtMs);
    const times = claim.event === TRAIL_EVENT.ARRIVED
      ? { foundAtMs: earliest(held?.foundAtMs ?? null, issuedAtMs) }
      : { firstClueAtMs: earliest(held?.firstClueAtMs ?? null, issuedAtMs) };
    const trail = await tx.megastructureTrail.upsert({
      where, update: times, create: { playerId, regionH3, kind: claim.kind, ...times }
    });
    const bearing = claim.event === TRAIL_EVENT.BEARING || claim.event === TRAIL_EVENT.LOCATED;
    record = await tx.megastructureTrailRecord.create({
      data: {
        playerId,
        sourceKey,
        regionH3,
        event: claim.event,
        issuedAtMs,
        cellH3: claim.cellH3 || null,
        systemH3: claim.systemH3 || null,
        ...(bearing && {
          bearingSystemH3: claim.bearingSystemH3,
          bearingLatitude: claim.bearingLatitude,
          bearingLongitude: claim.bearingLongitude,
          bearingDeg: claim.bearingDeg
        }),
        evidenceChancePct: claim.evidenceChancePct,
        evidenceGuaranteedTry: claim.evidenceGuaranteedTry,
        text: claim.text
      }
    });
    const paid = await payArrival(tx, user, trail);
    if (paid) {
      record = await tx.megastructureTrailRecord.update({
        where: key, data: { creditsAwarded: paid.credits, captainXpAwarded: paid.captainXp }
      });
    }
  }

  const trail = await tx.megastructureTrail.findUnique({ where, include: { records: true } });
  // The arrival's answer names the structure's reward even when a late clue's delivery was what paid it.
  const arrival = record.event === TRAIL_EVENT.ARRIVED;
  return {
    result: applied ? CLAIM_RESULT.ALREADY_RECORDED : CLAIM_RESULT.RECORDED,
    creditsAwarded: arrival ? trail.rewardCredits : record.creditsAwarded,
    captainXpAwarded: arrival ? trail.rewardCaptainXp : record.captainXpAwarded,
    ...(isTrail(trail) && { trail: journalTrail(trail) })
  };
}

/** `db` is the Prisma client or an open transaction. Every trail of the pilot's journal, by region. */
export async function journalOf(db, playerId) {
  const rows = await db.megastructureTrail.findMany({
    where: { playerId }, include: { records: true }, orderBy: { regionH3: 'asc' }
  });
  return rows.filter(isTrail).map(journalTrail);
}
