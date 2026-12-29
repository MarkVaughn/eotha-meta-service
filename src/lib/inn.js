import { Wealth } from './contracts/penalty/eotha/common/v1/sector.js';
import { SHORE_LEAVE_COOLDOWN_MS } from '../config/crew.js';
import { moraleAfterCappedGain, moraleBand } from '../config/crew-morale.js';
import { activeCrewOf } from './crew.js';
import { dockLeaveKind, shoreLeaveTerms } from './crew-docking.js';
import { stationServices } from './outfitting-station.js';

// An inn stay (POST /game/captain/rest, docked-stations design Captain Decision #7): what a night costs at a station by
// the Wealth of the dock, from a destitute dock's hot-bunk hostel to a thriving one's admiralty suites. An outpost's
// inn charges half (innStayCredits).
export const INN_STAY_CREDITS = Object.freeze({
  [Wealth.WEALTH_DESTITUTE]: 5,
  [Wealth.WEALTH_STRUGGLING]: 8,
  [Wealth.WEALTH_COMFORTABLE]: 12,
  [Wealth.WEALTH_THRIVING]: 15
});
// A dock whose wealth is unknown (UNSPECIFIED, or a number this service does not know) charges the top price, so an
// unknown profile never sells the stay cheaper than a known one.
const UNKNOWN_WEALTH_STAY_CREDITS = Math.max(...Object.values(INN_STAY_CREDITS));

/**
 * What a night costs at the dock the docked `receipt` vouches for: the price for its Wealth, or at a moon or planet
 * outpost, whose inn gives outpost rest, half that rounded up. A Chef who makes the outpost count as a station does not
 * change the price. Every dock sells one: rooms are presentation, so the stay is the inn's where the dock has
 * `INN_QUARTERS` and the ship's cabin on the concourse where it has none.
 */
export const innStayCredits = (receipt) => {
  const credits = INN_STAY_CREDITS[stationServices.wealth(receipt)] ?? UNKNOWN_WEALTH_STAY_CREDITS;
  return stationServices.isOutpost(receipt) ? Math.ceil(credits / 2) : credits;
};

// How long after a paid stay the next one at the same dock is refused: the length of the shore-leave cooldown, but run
// from paid stays alone, so the free leave a docking gives never holds back a stay (Captain ruling, 2026-12-08).
export const INN_STAY_COOLDOWN_MS = SHORE_LEAVE_COOLDOWN_MS;

const leaveKey = (ship, receipt) => ({ spaceshipId_stationId: { spaceshipId: ship.id, stationId: receipt.dockedEntityId } });

/**
 * `db` is the Prisma client or an open transaction. When the captain of `ship` may next pay for a stay at the dock
 * `receipt` vouches for: INN_STAY_COOLDOWN_MS after the last paid stay there, or 0 when none was taken there. The
 * shore leave a docking gives does not count, so a stay can be bought right after docking.
 */
export async function nextStayAtMs(db, ship, receipt) {
  const previous = await db.crewShoreLeave.findUnique({ where: leaveKey(ship, receipt) });
  return previous?.lastInnStayAtMs != null ? Number(previous.lastInnStayAtMs) + INN_STAY_COOLDOWN_MS : 0;
}

/**
 * Inside the transaction that holds the pilot's lock (`ship` is lockActiveShip's result, its dock already recorded
 * with recordCrewDock), after `nextStayAtMs` allowed it: an inn stay's shore leave at `nowMs`, on the terms of the
 * dock's kind (dockLeaveKind, shoreLeaveTerms), as for the free leave a docking gives. Every working member aboard
 * recovers that gain up to the rested cap, on top of any the docking itself just gave; a member customs hold
 * (`detained`) is not aboard and gains nothing, and a resigned member (morale 0) is
 * not recovered by a stay, only by explicit shore leave. The stay is recorded at this dock, so the inn's cooldown runs
 * again from now; it is also this dock's last leave, so a docking here within SHORE_LEAVE_COOLDOWN_MS gives no further
 * free leave. The flight fatigue counted since the last leave starts over, or at an outpost with no galley is halved.
 * Returns the ship as it now stands, the morale each member recovered and when the captain may next stay here.
 */
export async function restCrew(tx, ship, receipt, nowMs) {
  const crew = ship.crew;
  const kind = dockLeaveKind(receipt);
  // The same for every member: the stay clears the counted flight, or halves it at an outpost with no galley.
  const { flightMult } = shoreLeaveTerms(crew, kind);
  const moraleGains = [];
  for (const member of crew) {
    if (member.detained || member.morale <= 0) continue;
    const { gain, cap } = shoreLeaveTerms(crew, kind, member, receipt.controllingFactionId);
    const morale = moraleAfterCappedGain(member, gain, cap);
    if (morale !== member.morale) await tx.crewMember.update({ where: { id: member.id }, data: { morale } });
    moraleGains.push({
      crewId: member.id,
      crewClass: member.crewClass,
      moraleBefore: member.morale,
      morale,
      moraleBand: moraleBand(morale, member.quirkId),
      moraleGain: morale - member.morale
    });
  }
  const at = BigInt(nowMs);
  await tx.crewShoreLeave.upsert({
    where: leaveKey(ship, receipt),
    create: { spaceshipId: ship.id, stationId: receipt.dockedEntityId, lastLeaveAtMs: at, lastInnStayAtMs: at },
    update: { lastLeaveAtMs: at, lastInnStayAtMs: at }
  });
  const flightMsSinceLeave = Math.floor(ship.flightMsSinceLeave * flightMult);
  const data = { flightMsSinceLeave, lastLeaveStationId: receipt.dockedEntityId, lastLeaveAt: new Date(nowMs) };
  await tx.spaceship.update({ where: { id: ship.id }, data });
  return { ship: { ...ship, ...data, crew: await activeCrewOf(tx, ship.id) }, moraleGains, nextStayAtMs: nowMs + INN_STAY_COOLDOWN_MS };
}
