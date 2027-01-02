import { CASINO_DOCKING_FEE_CREDITS } from '../config/casino.js';
import { BERTH_FEE_CREDITS, BERTH_PERMIT_SKEW_MS } from '../config/docking.js';
import { expiresAtMs } from '../config/missions.js';
import { DockableKind } from './contracts/penalty/eotha/common/v1/sector.js';
import { isCasinoDock } from './outfitting-station.js';

// The guild shipyard's berth fee (merc-shipyard design §4.3), paid for a berth permit (eotha-contracts 1.45.0): the
// pilot pays when it hails the yard, with POST /game/dock/berth, and the engine docks it at the yard only with the
// signed permit. A casino ringworld's docking fee (eotha-contracts 1.87.0) is the same permit, paid the same way, and
// free for a pilot who comes to hand in one of its jobs. `permitRefusal` holds back the yard's services from a docking that no permit covers, as defense in
// depth behind the engine; the docked gate (src/lib/docked-gate.js) runs it for every gated docked route.

/**
 * Whether the dock `receipt` vouches for charges a berth fee: only the mercenary guild's shipyard does, the dock whose
 * receipt signs `DOCKABLE_KIND_SHIPYARD` (the one `stationServices.isMajorShipyard` names), and a casino ringworld. The
 * fee follows the signed kind itself rather than the `stationServices` seam, which describes what a dock stocks and
 * treats: a fee is owed for where the engine says the pilot docked, never for a stock profile.
 */
export const chargesBerth = (receipt) =>
  receipt.dockableKind === DockableKind.DOCKABLE_KIND_SHIPYARD || isCasinoDock(receipt);

/**
 * `db` is the Prisma client or an open transaction. Whether the pilot holds a job of the casino `stationId` that is
 * handed in there and ready to be: a bounty it offered (eotha-contracts 1.87.0: its passages end elsewhere) whose
 * fugitive a settled fight captured, and is not past handing in.
 */
export async function handsInCasinoJob(db, playerId, stationId) {
  const held = await db.playerMission.findMany({
    where: { playerId }, select: { missionId: true, offer: true, acceptedAt: true }
  });
  const nowMs = Date.now();
  const bounties = held
    .filter(({ offer, acceptedAt }) => offer.type === 'MISSION_TYPE_BOUNTY'
      && offer.origin_station_id === stationId && offer.destination_station_id === stationId
      && nowMs <= expiresAtMs(acceptedAt.getTime(), offer.duration_limit_ms))
    .map(({ missionId }) => missionId);
  if (bounties.length === 0) return false;
  return Boolean(await db.combatLedger.findFirst({
    where: { pilotId: playerId, bountyMissionId: { in: bounties } }, select: { nonce: true }
  }));
}

/**
 * `db` is the Prisma client or an open transaction. The berth permit that covers the docking `receipt` vouches for at
 * its yard, or null: the pilot's latest permit for that yard whose window, widened by the clock skew either side, holds
 * the time the docking completed. A permit admits: one that expires while the ship is docked keeps covering that docking.
 */
export async function coveringPermit(db, playerId, receipt) {
  const dockedAtMs = Number(receipt.dockedAtMs);
  return db.berthPermit.findFirst({
    where: {
      playerId,
      stationId: receipt.dockedEntityId,
      issuedAt: { lte: new Date(dockedAtMs + BERTH_PERMIT_SKEW_MS) },
      expiresAt: { gte: new Date(dockedAtMs - BERTH_PERMIT_SKEW_MS) }
    },
    orderBy: { issuedAt: 'desc' }
  });
}

/**
 * `db` is the Prisma client or an open transaction. The 402 body refusing `playerId` a docked service at the dock
 * `receipt` vouches for while that dock charges a berth fee and no berth permit covers the docking, or null. The docked
 * gate checks it after the station lockout on every gated route; only the routes a broke pilot needs to recover
 * (selling cargo and charts) and undocking are exempt.
 */
export async function permitRefusal(db, playerId, receipt) {
  if (!chargesBerth(receipt)) return null;
  if (await coveringPermit(db, playerId, receipt)) return null;
  const casino = isCasinoDock(receipt);
  return {
    error: casino
      ? 'The house does no business with a ship until its docking fee is paid.'
      : 'The guild does no business with a ship until its berth fee is paid.',
    code: 'berth_fee_unpaid',
    station_id: receipt.dockedEntityId,
    fee_credits: casino ? CASINO_DOCKING_FEE_CREDITS : BERTH_FEE_CREDITS
  };
}

/** The status a `permitRefusal` body is sent with. */
export const BERTH_UNPAID_STATUS = 402;
