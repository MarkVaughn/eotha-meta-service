// Player rules for missions. The offers themselves (which docks offer work, destinations, payout,
// time limit, berths, expiry) are the engine's: it signs every offer with its claim key
// (`src/lib/mission-offer.js`), and this service keeps no copy of the world to derive them from.
export const MISSION_COOLDOWN_MS = 5 * 60 * 1000; // per (player, origin station) after completion
export const MAX_REWARD_CREDITS = 2_147_483_647; // Player.credits is a 32-bit Int

// The completed missions GET /missions/active names, so a client can mark their offers done: those completed within
// this long, at most this many. The engine's offers live far shorter (30 minutes, a survivor passage 2), so every
// completed mission that can still be on a board is named.
export const COMPLETED_IDS_WINDOW_MS = 24 * 60 * 60 * 1000;
export const COMPLETED_IDS_MAX = 200;
// The most offers one POST /game/missions/crew-opinions answers: a mission board's worth.
export const CREW_OPINIONS_MAX_OFFERS = 32;

// How far ahead of this process's clock the engine may have signed an offer (clock skew).
// Only the not-in-the-future bound is relaxed; expiry is not.
export const MAX_OFFER_FUTURE_SKEW_MS = 5_000;

// Most missions of each type (the offer's `type`) a pilot may hold at once. The types are
// independent, so a pilot may hold one passage, three research, one gather, one charting, one convoy
// escort, one bounty, one survivor passage and one assault mission together. The two assault types (eotha-contracts
// 1.83.0) are the exception: they share one place, so at most one assault mission of either type is held.
// A held passage owns its own `required_berths` passengers; the passengers of an abandoned one stay
// aboard as hostages until dropped (HOSTAGE_*), so a pilot may hold a passage beside them.
export const MISSION_LIMITS = Object.freeze({
  MISSION_TYPE_PASSAGE: 1,
  MISSION_TYPE_RESEARCH: 3,
  MISSION_TYPE_GATHER: 1,
  MISSION_TYPE_CHARTING: 1,
  MISSION_TYPE_CONVOY_ESCORT: 1,
  MISSION_TYPE_BOUNTY: 1,
  MISSION_TYPE_RESCUE_PASSAGE: 1,
  MISSION_TYPE_BORDER_SKIRMISH: 1,
  MISSION_TYPE_OPEN_ASSAULT: 1
});

// The assault missions into contested zones: the engine runs their waves and signs the completion claim of a run that
// was won or withdrawn from (`withdrawn_after_wave`, the only claims that carry it).
export const ASSAULT_MISSION_TYPES = Object.freeze(['MISSION_TYPE_BORDER_SKIRMISH', 'MISSION_TYPE_OPEN_ASSAULT']);
export const isAssault = (type) => ASSAULT_MISSION_TYPES.includes(type);

// The types a shared extra slot (S6_ASTROGATOR_PRIME) can be used by: one slot in all, not one for each.
const SHARED_SLOT_TYPES = ['MISSION_TYPE_RESEARCH', 'MISSION_TYPE_GATHER'];
const heldOfType = (offers, type) => offers.filter((offer) => offer.type === type).length;

// The most of each type a pilot with `sharedSlots` extra slots and holding `offers` may hold: a shared type's limit
// counts the extra slots the other shared types are not already using, and an assault type's is taken up by a held
// mission of the other.
export function missionLimits(offers = [], sharedSlots = 0) {
  const assaults = offers.filter((offer) => isAssault(offer.type));
  if (sharedSlots <= 0 && assaults.length === 0) return MISSION_LIMITS;
  const overBase = (type) => Math.max(0, heldOfType(offers, type) - MISSION_LIMITS[type]);
  return Object.freeze({
    ...MISSION_LIMITS,
    ...Object.fromEntries(ASSAULT_MISSION_TYPES.map((type) => [
      type, Math.max(0, MISSION_LIMITS[type] - assaults.filter((offer) => offer.type !== type).length)
    ])),
    ...(sharedSlots > 0 && Object.fromEntries(SHARED_SLOT_TYPES.map((type) => {
      const usedByOthers = SHARED_SLOT_TYPES.filter((other) => other !== type).reduce((sum, other) => sum + overBase(other), 0);
      return [type, MISSION_LIMITS[type] + Math.max(0, sharedSlots - usedByOthers)];
    })))
  });
}

// Whether a pilot holding `offers` may take one more of `type`. A type with no limit is never taken.
export const underMissionLimit = (offers, type, sharedSlots = 0) =>
  heldOfType(offers, type) < (missionLimits(offers, sharedSlots)[type] ?? 0);

// A survivor passage (MISSION_TYPE_RESCUE_PASSAGE) is never on a dock's board: the engine signs it to the pilot
// when a merchant they rescued can't be saved, and its origin is the wreck. It is accepted in flight, with no
// docked receipt, only within RESCUE_PASSAGE_ACCEPT_WINDOW_MS of being offered; and as its origin is no dock,
// no station lockout refuses it and no origin cooldown is checked or started for it.
export const RESCUE_PASSAGE_ACCEPT_WINDOW_MS = 120_000;
const ACCEPTED_IN_FLIGHT_TYPES = new Set(['MISSION_TYPE_RESCUE_PASSAGE']);
export const isAcceptedInFlight = (type) => ACCEPTED_IN_FLIGHT_TYPES.has(type);

// A convoy escort is flown to defend the convoy, a bounty's fugitive is taken by disabling it in a fight and an assault
// is a fight, so only an armed ship may accept any of them: its working weapon damage, the
// `weapon_dps` computeShipAttributes derives from the WEAPONS tier, quality and health with the crew and captain effects
// in force (the attribute the session token signs for the engine's combat), must be above 0. No WEAPONS fitted, or a
// WEAPONS component at 0 % health, leaves it at 0. The other types need no weapons.
const ARMED_SHIP_TYPES = new Set(['MISSION_TYPE_CONVOY_ESCORT', 'MISSION_TYPE_BOUNTY', ...ASSAULT_MISSION_TYPES]);
export const requiresArmedShip = (type) => ARMED_SHIP_TYPES.has(type);
export const isArmed = (attributes) => attributes.weapon_dps > 0;

// The most a claim may pay over its offer's signed reward, for a type whose early completion earns the
// engine's speed bonus (a clean covert completion's clandestine bonus comes on top). A convoy escort has
// none, as the convoy sets the pace, and nor does a bounty, a survivor passage or an assault.
export const SPEED_BONUS_MAX_MULTIPLIER = 1.25;
const NO_SPEED_BONUS_TYPES = new Set([
  'MISSION_TYPE_CONVOY_ESCORT', 'MISSION_TYPE_BOUNTY', 'MISSION_TYPE_RESCUE_PASSAGE', ...ASSAULT_MISSION_TYPES
]);
export const hasSpeedBonus = (type) => !NO_SPEED_BONUS_TYPES.has(type);
// A convoy escort whose pilot beat off a pirate ambush on the route (combat design 5, phase 2B) is paid a bonus on
// top of the offer: the engine signs the escort's claim at up to this multiple of the offered reward. It is the
// engine's to grant (behind its own escort-ambush switch), so this service only lets a signed claim be paid that
// much; a claim above it is refused like any other overpaid claim. A bounty, a survivor passage and an assault never
// pay above their offer.
export const ESCORT_AMBUSH_BONUS_MAX_MULTIPLIER = 1.25;
const ESCORT_AMBUSH_BONUS_TYPES = new Set(['MISSION_TYPE_CONVOY_ESCORT']);
export const hasEscortAmbushBonus = (type) => ESCORT_AMBUSH_BONUS_TYPES.has(type);
const maxRewardMultiplier = (type) => {
  if (hasSpeedBonus(type)) return SPEED_BONUS_MAX_MULTIPLIER;
  return hasEscortAmbushBonus(type) ? ESCORT_AMBUSH_BONUS_MAX_MULTIPLIER : 1;
};
export const maxRewardCredits = (offer) => Math.floor(offer.reward_credits * maxRewardMultiplier(offer.type));

// A claim completed after its deadline is still paid, with the pay and reputation the engine decayed
// and signed, up to this much later: min(3 x the offer's duration limit, 24 h). Beyond it the mission
// can no longer be completed.
export const LATE_WINDOW_MULTIPLIER = 3;
export const MAX_LATE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const lateCutoffMs = (deadlineMs, durationLimitMs) =>
  deadlineMs + Math.min(LATE_WINDOW_MULTIPLIER * durationLimitMs, MAX_LATE_WINDOW_MS);

// A held mission closes by itself, as expired (src/lib/mission-abandon.js), once this is past. A claim completed by
// then still pays, however late it arrives: it reopens the mission.
export const expiresAtMs = (acceptedAtMs, durationLimitMs) => lateCutoffMs(acceptedAtMs + durationLimitMs, durationLimitMs);

// What abandoning a mission costs, by type: the reputation applied to the sponsoring faction and the
// cooldown it starts at the mission's origin, so accepting and abandoning cannot churn a dock's
// board. A passage cancelled while docked at its origin (the passengers step back off) is the
// administrative cancel; a passage abandoned anywhere else costs nothing here and starts no cooldown:
// its passengers stay aboard as hostages and the penalty comes at the disembark (HOSTAGE_*). A survivor
// passage costs nothing to abandon anywhere: the survivors step off at the next dock, never as hostages.
export const ABANDON_TERMS = Object.freeze({
  MISSION_TYPE_PASSAGE: Object.freeze({ reputation: -2, cooldownMs: 5 * 60 * 1000 }),
  MISSION_TYPE_RESEARCH: Object.freeze({ reputation: -8, cooldownMs: 15 * 60 * 1000 }),
  MISSION_TYPE_GATHER: Object.freeze({ reputation: -10, cooldownMs: 20 * 60 * 1000 }),
  MISSION_TYPE_CHARTING: Object.freeze({ reputation: -8, cooldownMs: 15 * 60 * 1000 }),
  MISSION_TYPE_CONVOY_ESCORT: Object.freeze({ reputation: -8, cooldownMs: 15 * 60 * 1000 }),
  // The design gives a bounty no figures of its own: the convoy escort's, tunable.
  MISSION_TYPE_BOUNTY: Object.freeze({ reputation: -8, cooldownMs: 15 * 60 * 1000 }),
  MISSION_TYPE_RESCUE_PASSAGE: Object.freeze({ reputation: 0, cooldownMs: 0 }),
  // An assault is abandoned on a bounty's terms.
  MISSION_TYPE_BORDER_SKIRMISH: Object.freeze({ reputation: -8, cooldownMs: 15 * 60 * 1000 }),
  MISSION_TYPE_OPEN_ASSAULT: Object.freeze({ reputation: -8, cooldownMs: 15 * 60 * 1000 })
});

// The free cancel, for a mistake: abandoned while docked at its origin no later than FREE_CANCEL_WINDOW_MS after it was
// accepted, a mission costs nothing (no standing, cooldown or crew morale). A pilot gets one per origin station in any
// FREE_CANCEL_INTERVAL_MS, so accepting and cancelling cannot churn a dock's board.
export const FREE_CANCEL_WINDOW_MS = 2 * 60 * 1000;
export const FREE_CANCEL_INTERVAL_MS = 30 * 60 * 1000;

// The hostage state of a passage abandoned away from its origin. The pilot disembarks the passengers
// while docked, and loses the faction's reputation: a base penalty by where they are dropped (the
// mission's destination, its origin or anywhere else), plus a time penalty of one point per
// HOSTAGE_MINUTES_PER_POINT whole minutes since the abandon (0.5 a minute), at most HOSTAGE_TIME_PENALTY_CAP.
// The clock runs at that one rate whether or not the pilot is logged in.
export const HOSTAGE_BASE_PENALTY = Object.freeze({
  DISEMBARK_PLACE_DESTINATION: 10,
  DISEMBARK_PLACE_ORIGIN: 12,
  DISEMBARK_PLACE_ELSEWHERE: 20
});
export const HOSTAGE_MINUTES_PER_POINT = 2;
export const HOSTAGE_TIME_PENALTY_CAP = 60;

// The sponsor the engine signs on independent work. With the three factions it is the only sponsor whose standing
// a mission moves (src/lib/reputation.js, missionFaction).
export const INDEPENDENT_FACTION_ID = 'independent';
