// Dropping a held mission: by the pilot (POST /game/missions/abandon) or because it expired. A held mission too late to
// hand in (expiresAtMs) is closed by no timer but by the next request that reads or changes the pilot's missions, as an
// abandon away from its origin, less the cooldown and the crew's morale, and dated when it expired. A claim completed
// in time reopens it (reopenExpiredMission).
import { FLYING_COLORS_MIN_REP } from '../config/factions.js';
import { expiresAtMs } from '../config/missions.js';
import { abandonOutcome } from './abandon-terms.js';
import { isLegacyRow } from './mission-offer.js';
import { lockPilot } from './pilot-lock.js';
import { LEDGER_REASONS, adjustReputation, standingsOf } from './reputation.js';

/** The `AbandonedMission.reason` of a mission closed because it expired. */
export const EXPIRED_REASON = 'expired';

// The mission type without its enum prefix, as AbandonedMission stores it.
const typeName = (offer) => offer.type.replace(/^MISSION_TYPE_/, '');

// Passengers the ship carries once a mission's `berths` disembark (never below zero). A passage
// boards its party, a survivor passage its survivors and a survey its one surveyor; a gather, charting,
// convoy escort or bounty mission boards no one.
export const unboarded = (ship, berths) => Math.max(0, ship.passengersAboard - berths);

const expiryOf = (row) => expiresAtMs(row.acceptedAt.getTime(), row.offer.duration_limit_ms);
// A row of an old format is cancelled uncharged instead (see GET /game/missions/active), however old it is.
const isExpired = (row, nowMs) => !isLegacyRow(row) && nowMs > expiryOf(row);

const activeShip = (tx, playerId) => tx.spaceship.findFirst({ where: { playerId, active: true }, orderBy: { createdAt: 'asc' } });
const colorsOf = async (tx, playerId) =>
  (await tx.player.findUnique({ where: { id: playerId }, select: { activeColorsFactionId: true } })).activeColorsFactionId;

/**
 * Inside `tx`, holding the pilot's lock: drops the held mission `row` on the terms `outcome` (abandonOutcome's). The row
 * becomes an AbandonedMission under `reason`, the sponsor is charged, and the mission's own passengers step off `ship`
 * (a passage's party, or a survey's one surveyor), except a hostage party, which stays aboard and keeps its berths.
 * `abandonedAtMs` is when the mission was given up, which the hostage clock runs from. Returns the ship's new passenger count. The cooldown and the crew's morale are the caller's.
 */
export async function abandonHeldMission(tx, { playerId, ship, row, outcome, reason, abandonedAtMs }) {
  const { offer } = row;
  const { hostage, factionId, reputationLoss } = outcome;
  const expired = reason === EXPIRED_REASON;
  await tx.playerMission.delete({ where: { id: row.id } });
  const colors = expired ? await colorsOf(tx, playerId) : null;
  if (factionId) {
    await adjustReputation(tx, playerId, factionId, reputationLoss, {
      reason: LEDGER_REASONS.MISSION_ABANDONED,
      missionId: row.missionId
    });
  }
  await tx.abandonedMission.create({
    data: {
      playerId,
      missionId: row.missionId,
      originStationId: row.originStationId,
      factionId: factionId ?? '',
      missionType: typeName(offer),
      reputationLoss,
      reason,
      expiryUnread: expired,
      // Kept to reopen it.
      ...(expired && { acceptedAt: row.acceptedAt }),
      ...((expired || offer.carries_contraband_or_operative) && { offer }),
      abandonedAt: new Date(abandonedAtMs),
      ...(hostage && {
        hostageBerths: offer.required_berths,
        originSystemH3: offer.origin_system_h3,
        destinationStationId: offer.destination_station_id || null,
        destinationSystemH3: offer.destination_system_h3 || null
      })
    }
  });
  // Every expired row keeps the colors an expiry stopped flying, so whichever is reopened can fly them again.
  if (expired && !(await colorsOf(tx, playerId))) {
    const lost = colors ?? (await tx.abandonedMission.findFirst({
      where: { playerId, reason: EXPIRED_REASON, colorsFactionId: { not: null } }
    }))?.colorsFactionId;
    if (lost) await tx.abandonedMission.updateMany({ where: { playerId, reason: EXPIRED_REASON }, data: { colorsFactionId: lost } });
  }
  const passengersAboard = hostage ? ship.passengersAboard : unboarded(ship, offer.required_berths);
  await tx.spaceship.update({ where: { id: ship.id }, data: { passengersAboard } });
  return passengersAboard;
}

/**
 * `db` is the Prisma client or an open transaction, and `rows` the pilot's PlayerMission rows if the caller has just
 * read them. Closes every held mission that has expired, under the pilot's lock and in one transaction, so requests at
 * once charge each only once. Returns false when none had expired, at no cost beyond reading the rows. True means the
 * ship, the standings and the missions the caller read before may be out of date.
 */
export async function closeExpiredMissions(db, playerId, rows) {
  const read = (client) => client.playerMission.findMany({ where: { playerId }, orderBy: [{ acceptedAt: 'asc' }, { id: 'asc' }] });
  const held = rows ?? await read(db);
  if (!held.some((row) => isExpired(row, Date.now()))) return false;
  const close = async (tx) => {
    await lockPilot(tx, playerId);
    const nowMs = Date.now();
    const expired = (await read(tx)).filter((row) => isExpired(row, nowMs));
    if (expired.length === 0) return;
    let ship = await activeShip(tx, playerId);
    for (const row of expired) {
      const passengersAboard = await abandonHeldMission(tx, {
        playerId, ship, row, outcome: abandonOutcome(row.offer, false), reason: EXPIRED_REASON, abandonedAtMs: expiryOf(row)
      });
      ship = { ...ship, passengersAboard };
    }
  };
  await (db.$transaction ? db.$transaction(close) : close(db));
  return true;
}

/**
 * `db` is the Prisma client or an open transaction. The AbandonedMission row of the mission `missionId` if it can be
 * reopened, else null: it was closed as expired, and neither have its hostages been dropped (which replaces the
 * reason) nor has customs seized it.
 */
export async function reopenableMission(db, playerId, missionId) {
  const row = await db.abandonedMission.findUnique({ where: { playerId_missionId: { playerId, missionId } } });
  if (row?.reason !== EXPIRED_REASON) return null;
  return await db.customsSeizure.findFirst({ where: { playerId, missionId }, select: { id: true } }) ? null : row;
}

/**
 * Inside `tx`, holding the pilot's lock: if `missionId` is reopenable, undoes its close, so that it is held again as it
 * was. The standing returned is what the ledger says the close took.
 */
export async function reopenExpiredMission(tx, playerId, missionId) {
  const row = await reopenableMission(tx, playerId, missionId);
  if (!row) return;
  const { offer, acceptedAt, originStationId } = row;
  await tx.abandonedMission.delete({ where: { id: row.id } });
  await tx.playerMission.create({ data: { playerId, missionId, originStationId, offer, acceptedAt } });
  const charge = await tx.reputationLedger.findFirst({ where: { playerId, missionId, reason: LEDGER_REASONS.MISSION_ABANDONED } });
  if (charge) {
    await adjustReputation(tx, playerId, row.factionId, -charge.factionDelta, { reason: LEDGER_REASONS.MISSION_ABANDONED, missionId });
  }
  if (row.colorsFactionId && (await standingsOf(tx, playerId))[row.colorsFactionId] >= FLYING_COLORS_MIN_REP) {
    await tx.player.updateMany({ where: { id: playerId, activeColorsFactionId: null }, data: { activeColorsFactionId: row.colorsFactionId } });
  }
  // A hostage party never left.
  if (row.hostageBerths === 0) {
    const ship = await activeShip(tx, playerId);
    await tx.spaceship.update({ where: { id: ship.id }, data: { passengersAboard: ship.passengersAboard + offer.required_berths } });
  }
}

/**
 * `db` is the Prisma client or an open transaction. Whether the mission `missionId`, no longer held, was closed because
 * it expired; with no `missionId`, whether that is what became of the last mission the pilot gave up or lost that way.
 */
export async function closedAsExpired(db, playerId, missionId) {
  const row = missionId === undefined
    ? await db.abandonedMission.findFirst({ where: { playerId }, orderBy: [{ abandonedAt: 'desc' }, { id: 'desc' }] })
    : await db.abandonedMission.findUnique({ where: { playerId_missionId: { playerId, missionId } } });
  return row?.reason === EXPIRED_REASON;
}
