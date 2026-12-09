import { BERTH_UNPAID_STATUS, permitRefusal } from './berth.js';
import { stationLockoutRefusal } from './customs.js';

// The docked-service gate, deny by default (berth permit design §4.7 and §4.8). Every route under /game and /ship
// declares in `config.docked` how it treats a docking, and src/plugins/docked-gate.js refuses to start a server with a
// route that declares nothing:
//   'gated'  a docked service: once the route has verified the docked receipt it calls `dockedGateRefusal`, which
//            refuses a pilot the dock has locked out and, at the guild shipyard, a docking no berth permit covers;
//   'exempt' a route a pilot must reach whatever the dock thinks of them;
//   'none'   not a docked route, so there is no docking to gate.
export const DOCKED_CLASSES = Object.freeze(['gated', 'exempt', 'none']);

/**
 * The gate of a docked service, as `[status, body]`, or null: 403 with the lockout's body when the station the verified
 * docked `receipt` names has locked the pilot out, then 402 `berth_fee_unpaid` when that dock is the guild shipyard and
 * no berth permit covers the docking (`permitRefusal`). Call it only after the route has verified the receipt: the
 * gate trusts its fields. `db` is the Prisma client. With `lockout: false` the station lockout is not checked, for the
 * mission routes a locked-out pilot still reaches (completing and abandoning a mission); the berth always is. Changes
 * nothing.
 */
export async function dockedGateRefusal(request, db, receipt, { nowMs = Date.now(), lockout = true } = {}) {
  const lockedOut = lockout && await stationLockoutRefusal(db, request.user.sub, receipt.dockedEntityId, nowMs);
  if (lockedOut) return [403, lockedOut];
  const berth = await permitRefusal(db, request.user.sub, receipt);
  return berth ? [BERTH_UNPAID_STATUS, berth] : null;
}
