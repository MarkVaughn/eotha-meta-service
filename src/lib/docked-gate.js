import { CASINO_GUILD_ID, MERC_GUILD_ID } from '../config/guild.js';
import { BERTH_UNPAID_STATUS, chargesBerth, permitRefusal } from './berth.js';
import { stationLockoutRefusal } from './customs.js';
import { guildBanRefusal } from './guild-ban.js';
import { isCasinoDock } from './outfitting-station.js';

// The docked-service gate, deny by default (berth permit design §4.7 and §4.8). Every route under /game and /ship
// declares in `config.docked` how it treats a docking, and src/plugins/docked-gate.js refuses to start a server with a
// route that declares nothing:
//   'gated'  a docked service: once the route has verified the docked receipt it calls `dockedGateRefusal`, which
//            refuses a pilot the dock has locked out and, at the guild shipyard or a casino ringworld, a pilot its guild
//            has banned and a docking no berth permit covers;
//   'exempt' a route a pilot must reach whatever the dock thinks of them;
//   'none'   not a docked route, so there is no docking to gate.
export const DOCKED_CLASSES = Object.freeze(['gated', 'exempt', 'none']);

/**
 * The gate of a docked service, as `[status, body]`, or null: 403 with the lockout's body when the station the verified
 * docked `receipt` names has locked the pilot out, or when that dock is the guild shipyard or a casino ringworld and its
 * guild has banned the pilot (`guildBanRefusal`, eotha-contracts 1.47.0 and 1.87.0), then 402 `berth_fee_unpaid` when
 * that dock charges a berth and no berth permit covers the docking (`permitRefusal`). Call it only after the route has verified the receipt: the
 * gate trusts its fields. `db` is the Prisma client. With `lockout: false` neither the station lockout nor the guild
 * ban is checked, for the mission routes a locked-out pilot still reaches (completing and abandoning a mission); the
 * berth always is. Changes nothing.
 */
export async function dockedGateRefusal(request, db, receipt, { nowMs = Date.now(), lockout = true } = {}) {
  const lockedOut = lockout && await stationLockoutRefusal(db, request.user.sub, receipt.dockedEntityId, nowMs);
  if (lockedOut) return [403, lockedOut];
  const banned = lockout && chargesBerth(receipt) && await guildBanRefusal(
    db, request.user.sub, receipt.dockedEntityId, nowMs, isCasinoDock(receipt) ? CASINO_GUILD_ID : MERC_GUILD_ID
  );
  if (banned) return [403, banned];
  const berth = await permitRefusal(db, request.user.sub, receipt);
  return berth ? [BERTH_UNPAID_STATUS, berth] : null;
}
