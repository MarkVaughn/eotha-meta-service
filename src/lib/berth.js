import { BERTH_FEE_CREDITS, BERTH_REDOCK_GRACE_MS } from '../config/docking.js';
import { DockableKind } from './contracts/penalty/eotha/common/v1/sector.js';

// The guild shipyard's berth fee (merc-shipyard design §4.3). The engine docks a pilot at a yard as at any independent
// dock and never looks at the wallet, so the fee is charged here, after docking: POST /game/dock/berth takes it, and
// `berthRefusal` holds back the yard's services until it is paid.

/**
 * Whether the dock `receipt` vouches for charges a berth fee: only the mercenary guild's shipyard does, the dock whose
 * receipt signs `DOCKABLE_KIND_SHIPYARD` (the one `stationServices.isMajorShipyard` names). The fee follows the signed
 * kind itself rather than the `stationServices` seam, which describes what a dock stocks and treats: a fee is owed
 * for where the engine says the pilot docked, never for a stock profile.
 */
export const chargesBerth = (receipt) => receipt.dockableKind === DockableKind.DOCKABLE_KIND_SHIPYARD;

/**
 * `db` is the Prisma client or an open transaction. The pilot's berth payment that covers the docking `receipt`
 * vouches for, or null: the latest one made at that dock no earlier than BERTH_REDOCK_GRACE_MS before the docking
 * completed. A payment made during the docking always covers it, and one made within the hour before it covers it too
 * (a re-dock).
 */
export function coveringBerth(db, playerId, receipt) {
  return db.berthPayment.findFirst({
    where: {
      playerId,
      stationId: receipt.dockedEntityId,
      paidAt: { gte: new Date(Number(receipt.dockedAtMs) - BERTH_REDOCK_GRACE_MS) }
    },
    orderBy: { paidAt: 'desc' }
  });
}

/**
 * The view of a `BerthPayment` row: the docking it was paid for, when, what it cost, and until when a new docking at
 * the same yard is covered by it (one that completes at or before `redock_covered_until_ms`).
 */
export const berthView = (row) => ({
  station_id: row.stationId,
  docked_at_ms: Number(row.dockedAtMs),
  paid_at_ms: row.paidAt.getTime(),
  fee_credits: row.feeCredits,
  redock_covered_until_ms: row.paidAt.getTime() + BERTH_REDOCK_GRACE_MS
});

/**
 * `db` is the Prisma client or an open transaction. The 402 body refusing `playerId` a docked service at the dock
 * `receipt` vouches for while that dock charges a berth fee the docking has not paid, or null. Every docked route that
 * checks a station lockout checks this after it, except the ones a broke pilot needs to recover: selling cargo and
 * charts, and undocking.
 */
export async function berthRefusal(db, playerId, receipt) {
  if (!chargesBerth(receipt)) return null;
  if (await coveringBerth(db, playerId, receipt)) return null;
  return {
    error: 'The guild does no business with a ship until its berth fee is paid.',
    code: 'berth_fee_unpaid',
    station_id: receipt.dockedEntityId,
    fee_credits: BERTH_FEE_CREDITS
  };
}

/** The status a `berthRefusal` body is sent with. */
export const BERTH_UNPAID_STATUS = 402;
