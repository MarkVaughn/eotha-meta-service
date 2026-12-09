import { BERTH_FEE_CREDITS, BERTH_PERMIT_SKEW_MS, BERTH_REDOCK_GRACE_MS } from '../config/docking.js';
import { DockableKind } from './contracts/penalty/eotha/common/v1/sector.js';

// The guild shipyard's berth fee (merc-shipyard design §4.3), paid for a berth permit (eotha-contracts 1.45.0): the
// pilot pays when it hails the yard (or, for a docking no permit covers yet, while docked) with POST /game/dock/berth,
// and the engine docks it at the yard only with the signed permit. `permitRefusal` holds back the yard's services from
// a docking that no permit covers, as defense in depth behind the engine.

/**
 * Whether the dock `receipt` vouches for charges a berth fee: only the mercenary guild's shipyard does, the dock whose
 * receipt signs `DOCKABLE_KIND_SHIPYARD` (the one `stationServices.isMajorShipyard` names). The fee follows the signed
 * kind itself rather than the `stationServices` seam, which describes what a dock stocks and treats: a fee is owed
 * for where the engine says the pilot docked, never for a stock profile.
 */
export const chargesBerth = (receipt) => receipt.dockableKind === DockableKind.DOCKABLE_KIND_SHIPYARD;

/**
 * `db` is the Prisma client or an open transaction. What covers the docking `receipt` vouches for at its yard, or null:
 * `{ permit }`, the pilot's latest berth permit for that yard that was bought for this docking (`coversDockedAtMs`) or
 * whose window, widened by the clock skew either side, holds the time the docking completed (a permit admits: one that
 * expires while the ship is docked keeps covering that docking); or else `{ payment }`, a legacy `BerthPayment` made at
 * that yard no earlier than BERTH_REDOCK_GRACE_MS before the docking completed.
 */
export async function coveringBerth(db, playerId, receipt) {
  const stationId = receipt.dockedEntityId;
  const dockedAtMs = Number(receipt.dockedAtMs);
  const permit = await db.berthPermit.findFirst({
    where: {
      playerId,
      stationId,
      OR: [
        { coversDockedAtMs: BigInt(receipt.dockedAtMs) },
        { issuedAt: { lte: new Date(dockedAtMs + BERTH_PERMIT_SKEW_MS) }, expiresAt: { gte: new Date(dockedAtMs - BERTH_PERMIT_SKEW_MS) } }
      ]
    },
    orderBy: { issuedAt: 'desc' }
  });
  if (permit) return { permit };
  const payment = await db.berthPayment.findFirst({
    where: { playerId, stationId, paidAt: { gte: new Date(dockedAtMs - BERTH_REDOCK_GRACE_MS) } },
    orderBy: { paidAt: 'desc' }
  });
  return payment ? { payment } : null;
}

/**
 * The view of what covers a docking (a `coveringBerth` result): the docking it was bought for (null for a permit bought
 * with a hail, before docking), when it was paid, what it cost, and until when a docking at the same yard is covered by
 * it (one that completes at or before `redock_covered_until_ms`).
 */
export function berthView({ permit, payment }) {
  if (permit) {
    return {
      station_id: permit.stationId,
      docked_at_ms: permit.coversDockedAtMs === null ? null : Number(permit.coversDockedAtMs),
      paid_at_ms: permit.issuedAt.getTime(),
      fee_credits: permit.feeCredits,
      redock_covered_until_ms: permit.expiresAt.getTime()
    };
  }
  return {
    station_id: payment.stationId,
    docked_at_ms: Number(payment.dockedAtMs),
    paid_at_ms: payment.paidAt.getTime(),
    fee_credits: payment.feeCredits,
    redock_covered_until_ms: payment.paidAt.getTime() + BERTH_REDOCK_GRACE_MS
  };
}

/**
 * `db` is the Prisma client or an open transaction. The 402 body refusing `playerId` a docked service at the dock
 * `receipt` vouches for while that dock charges a berth fee and no berth permit (or legacy payment) covers the docking,
 * or null. Every docked route that checks a station lockout checks this after it, except the ones a broke pilot needs
 * to recover: selling cargo and charts, and undocking.
 */
export async function permitRefusal(db, playerId, receipt) {
  if (!chargesBerth(receipt)) return null;
  if (await coveringBerth(db, playerId, receipt)) return null;
  return {
    error: 'The guild does no business with a ship until its berth fee is paid.',
    code: 'berth_fee_unpaid',
    station_id: receipt.dockedEntityId,
    fee_credits: BERTH_FEE_CREDITS
  };
}

/** The status a `permitRefusal` body is sent with. */
export const BERTH_UNPAID_STATUS = 402;
