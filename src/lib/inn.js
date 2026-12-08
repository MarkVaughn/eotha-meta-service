import { Wealth } from './contracts/penalty/eotha/common/v1/sector.js';
import { SHORE_LEAVE_COOLDOWN_MS } from '../config/crew.js';
import { moraleAfterCappedGain, moraleBand } from '../config/crew-morale.js';
import { activeCrewOf } from './crew.js';
import { shoreLeaveTerms } from './crew-docking.js';
import { stationServices } from './outfitting-station.js';

// An inn stay (POST /game/captain/rest, docked-stations design Captain Decision #7): what a night costs by the Wealth
// of the dock, from a destitute dock's hot-bunk hostel to a thriving one's admiralty suites.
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
 * What a night costs at the dock the docked `receipt` vouches for. Every dock sells one: rooms are presentation, so
 * the stay is the inn's where the dock has `INN_QUARTERS` and the ship's cabin on the concourse where it has none.
 */
export const innStayCredits = (receipt) => INN_STAY_CREDITS[stationServices.wealth(receipt)] ?? UNKNOWN_WEALTH_STAY_CREDITS;

const leaveKey = (ship, receipt) => ({ spaceshipId_stationId: { spaceshipId: ship.id, stationId: receipt.dockedEntityId } });

/**
 * `db` is the Prisma client or an open transaction. When the crew of `ship` may next take shore leave at the dock
 * `receipt` vouches for: SHORE_LEAVE_COOLDOWN_MS after the last leave there, the one a docking gave included, or 0
 * when none was taken there.
 */
export async function nextLeaveAtMs(db, ship, receipt) {
  const previous = await db.crewShoreLeave.findUnique({ where: leaveKey(ship, receipt) });
  return previous ? Number(previous.lastLeaveAtMs) + SHORE_LEAVE_COOLDOWN_MS : 0;
}

/**
 * Inside the transaction that holds the pilot's lock (`ship` is lockActiveShip's result, its dock already recorded
 * with recordCrewDock), after `nextLeaveAtMs` allowed it: an inn stay's shore leave at `nowMs`. Every working member
 * aboard recovers the shore-leave gain the docking would give (shoreLeaveTerms), up to the rested cap; a resigned
 * member (morale 0) is not recovered by a stay, only by explicit shore leave. The leave is recorded at this dock, so
 * the cooldown runs again from now, and the flight fatigue counted since the last leave starts over. Returns the ship
 * as it now stands, the morale each member recovered and when the crew may next take leave here.
 */
export async function restCrew(tx, ship, receipt, nowMs) {
  const crew = ship.crew;
  const moraleGains = [];
  for (const member of crew) {
    if (member.morale <= 0) continue;
    const { gain, cap } = shoreLeaveTerms(crew, 'STATION', member, receipt.controllingFactionId);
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
    create: { spaceshipId: ship.id, stationId: receipt.dockedEntityId, lastLeaveAtMs: at },
    update: { lastLeaveAtMs: at }
  });
  const data = { flightMsSinceLeave: 0, lastLeaveStationId: receipt.dockedEntityId, lastLeaveAt: new Date(nowMs) };
  await tx.spaceship.update({ where: { id: ship.id }, data });
  return { ship: { ...ship, ...data, crew: await activeCrewOf(tx, ship.id) }, moraleGains, nextLeaveAtMs: nowMs + SHORE_LEAVE_COOLDOWN_MS };
}
