import { DockableKind, Wealth } from './contracts/penalty/eotha/common/v1/sector.js';
import { RANKS } from '../config/crew.js';
import { TRAUMA_FEE_WAIVER_MIN_RANK, TRAUMA_TREATED_MORALE_FLOOR, TRAUMA_TREATMENT_FEE_CREDITS } from '../config/expedition.js';
import { stationServices } from './outfitting-station.js';

// The kinds of dock with medical facilities. Mining docks have none.
const INFIRMARY_KINDS = Object.freeze([
  DockableKind.DOCKABLE_KIND_COLONY,
  DockableKind.DOCKABLE_KIND_RESEARCH,
  DockableKind.DOCKABLE_KIND_TRADING,
  DockableKind.DOCKABLE_KIND_SHIPYARD
]);
// The wealth an outpost of those kinds needs for an infirmary; a station needs none.
const OUTPOST_INFIRMARY_WEALTHS = Object.freeze([Wealth.WEALTH_COMFORTABLE, Wealth.WEALTH_THRIVING]);

/**
 * Whether the dock the docked `receipt` vouches for has an infirmary (the engine's `has_infirmary`): a colony,
 * research, trading or shipyard dock that is a station, or such an outpost that is comfortable or thriving (not one of
 * unknown wealth). A mining dock never has one. A dock of unknown kind (the receipt signs UNSPECIFIED) qualifies only
 * while `stationServices.requireKnownDockableKind` is off; it is on, so it does not.
 */
export function hasInfirmary(receipt) {
  const kind = stationServices.dockableKind(receipt);
  if (kind === DockableKind.DOCKABLE_KIND_UNSPECIFIED) return !stationServices.requireKnownDockableKind;
  return INFIRMARY_KINDS.includes(kind)
    && (!stationServices.isOutpost(receipt) || OUTPOST_INFIRMARY_WEALTHS.includes(stationServices.wealth(receipt)));
}

/** Whether `member` is still incapacitated by an expedition trauma at `nowMs`. */
export const isTraumatized = (member, nowMs) => member.traumaUntil != null && member.traumaUntil.getTime() > nowMs;

/**
 * Whether the active `crew` includes a Doctor who treats for free: Adept or Master,
 * not held by customs and not themselves incapacitated.
 */
export const hasWaivingDoctor = (crew, nowMs) => crew.some((member) => member.crewClass === 'DOCTOR'
  && RANKS.indexOf(member.rank) >= RANKS.indexOf(TRAUMA_FEE_WAIVER_MIN_RANK)
  && !member.detained
  && !isTraumatized(member, nowMs));

/** The medical fee for treating `member` aboard a ship with the active `crew`: 0 with a waiving Doctor. */
export const treatmentFee = (member, crew, nowMs) => (hasWaivingDoctor(crew, nowMs) ? 0 : TRAUMA_TREATMENT_FEE_CREDITS[member.rank]);

/** The morale a treated `member` is left with: at least the nominal floor, but a resigned member (0) stays resigned. */
export const treatedMorale = (member) => (member.morale > 0 ? Math.max(member.morale, TRAUMA_TREATED_MORALE_FLOOR) : 0);
