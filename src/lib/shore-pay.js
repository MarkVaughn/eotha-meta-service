import { Wealth } from './contracts/penalty/eotha/common/v1/sector.js';
import { SHORE_PAY_COOLDOWN_MS, SHORE_PAY_CREDITS, SHORE_PAY_MORALE_GAIN, SHORE_PAY_WEALTHS } from '../config/crew.js';
import { moraleAfterCappedGain, moraleBand, shorePayCap } from '../config/crew-morale.js';
import { activeCrewOf } from './crew.js';
import { stationServices } from './outfitting-station.js';

// Shore pay (POST /game/crew/shore-pay): a stipend for the crew aboard that lifts their morale above what free shore
// leave and an inn stay reach. The terms are in src/config/crew.js.

/** Whether the dock the docked `receipt` vouches for sells shore pay, by its signed Wealth; unknown does not. */
export const sellsShorePay = (receipt) => SHORE_PAY_WEALTHS.some((name) => Wealth[`WEALTH_${name}`] === stationServices.wealth(receipt));

const leaveKey = (ship, receipt) => ({ spaceshipId_stationId: { spaceshipId: ship.id, stationId: receipt.dockedEntityId } });

/**
 * `db` is the Prisma client or an open transaction. Why shore pay cannot be bought again at the dock `receipt` vouches
 * for at `nowMs`, as `{ nextShorePayAtMs }`, or null. It is sold once per docking (the last one here was bought at or
 * after the receipt's `dockedAtMs`), and not within SHORE_PAY_COOLDOWN_MS of the last one here, whatever the docking.
 */
export async function shorePayWait(db, ship, receipt, nowMs) {
  const previous = await db.crewShoreLeave.findUnique({ where: leaveKey(ship, receipt) });
  if (previous?.lastShorePayAtMs == null) return null;
  const paidAtMs = Number(previous.lastShorePayAtMs);
  const nextShorePayAtMs = paidAtMs + SHORE_PAY_COOLDOWN_MS;
  return paidAtMs >= receipt.dockedAtMs || nextShorePayAtMs > nowMs ? { nextShorePayAtMs } : null;
}

/**
 * The members of `crew` (the crew aboard) that shore pay would lift, each `{ member, morale }` with the morale it brings
 * them to: the working ones (morale above 0, not held by customs) below the limit. The limit is read from the crew as it
 * stands before anyone is paid.
 */
export function shorePayGains(crew) {
  const cap = shorePayCap(crew);
  return crew
    .filter((member) => member.morale > 0 && !member.detained && member.morale < cap)
    .map((member) => ({ member, morale: moraleAfterCappedGain(member, SHORE_PAY_MORALE_GAIN, cap) }));
}

/** What shore pay for `gains` (shorePayGains) costs: SHORE_PAY_CREDITS by each member's rank, cut to the limit or not. */
export const shorePayCredits = (gains) => gains.reduce((total, { member }) => total + SHORE_PAY_CREDITS[member.rank], 0);

/**
 * Inside the transaction that holds the pilot's lock (`ship` is lockActiveShip's result, its dock already recorded with
 * recordCrewDock), after `shorePayWait` allowed it and the price was charged: applies `gains` (shorePayGains) and records
 * the purchase at this dock. The recorded time is never before the receipt's docking, so a second purchase in the same
 * docking is told apart even when the engine's clock runs ahead. It moves neither the free leave's nor the inn's
 * cooldown, nor the counted flight. Returns the ship as it now stands, what each member gained and when this dock next
 * sells shore pay.
 */
export async function payShore(tx, ship, receipt, gains, nowMs) {
  const moraleGains = [];
  for (const { member, morale } of gains) {
    await tx.crewMember.update({ where: { id: member.id }, data: { morale } });
    moraleGains.push({
      crewId: member.id,
      crewClass: member.crewClass,
      moraleBefore: member.morale,
      morale,
      moraleBand: moraleBand(morale, member.quirkId),
      moraleGain: morale - member.morale
    });
  }
  const paidAtMs = Math.max(nowMs, receipt.dockedAtMs);
  const lastShorePayAtMs = BigInt(paidAtMs);
  await tx.crewShoreLeave.upsert({
    where: leaveKey(ship, receipt),
    // A dock with no row yet has given no leave: 0 leaves the free leave's cooldown unstarted.
    create: { spaceshipId: ship.id, stationId: receipt.dockedEntityId, lastLeaveAtMs: 0n, lastShorePayAtMs },
    update: { lastShorePayAtMs }
  });
  return { ship: { ...ship, crew: await activeCrewOf(tx, ship.id) }, moraleGains, nextShorePayAtMs: paidAtMs + SHORE_PAY_COOLDOWN_MS };
}
