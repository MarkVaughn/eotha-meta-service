import { BERTH_UNPAID_STATUS, permitRefusal } from './berth.js';
import { stationLockoutRefusal } from './customs.js';

// The docked-service gate, deny by default (berth permit design §4.7 and §4.8). Every route under /game and /ship
// declares in `config.docked` how it treats a docking, and src/plugins/docked-gate.js refuses to start a server with a
// route that declares nothing:
//   'gated'  a docked service: once the route has verified the docked receipt it calls `dockedGateRefusal`, which
//            refuses a pilot the dock has locked out and, at the guild shipyard, a docking no berth permit covers;
//   'exempt' a route a pilot must reach whatever the dock thinks of them, with the reason in `config.exemptBecause`;
//   'none'   a route that takes no docked receipt, so there is no docking to gate.
export const DOCKED_CLASSES = Object.freeze(['gated', 'exempt', 'none']);

// The docked receipt a route takes: `dockedReceipt` in the body, or, for a GET, `receipt` in the query (the JSON of the
// same object).
export const takesDockedReceipt = (schema) =>
  Boolean(schema?.body?.properties?.dockedReceipt || schema?.querystring?.properties?.receipt);

// Whether a request carries a docked receipt where `takesDockedReceipt` looks for one.
export const carriesDockedReceipt = (request) => request.body?.dockedReceipt != null || request.query?.receipt != null;

/**
 * The gate of a docked service, as `[status, body]`, or null: 403 with the lockout's body when the station the verified
 * docked `receipt` names has locked the pilot out, then 402 `berth_fee_unpaid` when that dock is the guild shipyard and
 * no berth permit covers the docking (`permitRefusal`). Call it only after the route has verified the receipt: the
 * gate trusts its fields. `db` is the Prisma client. With `lockout: false` the station lockout is not checked, for the
 * mission routes a locked-out pilot still reaches (completing and abandoning a mission); the berth always is. Changes
 * nothing, and records on the request that the gate ran, which the plugin checks before a gated route answers.
 */
export async function dockedGateRefusal(request, db, receipt, { nowMs = Date.now(), lockout = true } = {}) {
  request.dockedGate = 'checked';
  const lockedOut = lockout && await stationLockoutRefusal(db, request.user.sub, receipt.dockedEntityId, nowMs);
  if (lockedOut) return [403, lockedOut];
  const berth = await permitRefusal(db, request.user.sub, receipt);
  return berth ? [BERTH_UNPAID_STATUS, berth] : null;
}

/**
 * Records that a gated route deliberately left a docked receipt it was sent unread, because the request is not a
 * docked one (a survivor passage accepted at the wreck). Nothing the receipt names is acted on.
 */
export function dockedGateNotApplicable(request) {
  request.dockedGate = 'not_docked';
}
