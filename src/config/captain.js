// Captain progression: the leveling curve, the XP each verified claim awards and the 18-trait catalog.
// Pure data and functions; the database side is src/lib/captain.js.
import { hasSpeedBonus } from './missions.js';
import { PILOT_QUIRKS, SKILL_TERMS } from './pilot-quirks.js';
export const MAX_CAPTAIN_LEVEL = 10;
export const TOTAL_TRAITS_DEFINED = 18;
// Points already spent in a branch before its Tier II traits, and its Tier III capstone, can be unlocked.
export const TIER_2_BRANCH_PREREQ = 2;
export const TIER_3_BRANCH_PREREQ = 4;
// Retirement (POST /game/captain/retire): the level an honors retirement needs, the fee of retiring
// before it, how many Legacy Doctrines may be in force at once, and the crew morale a member needs
// to be promoted to succeed the captain. Every retired captain is kept (RETAIN_ALL_RETIRED_CAPTAINS).
export const HONORS_RETIRE_MIN_LEVEL = 8;
export const EARLY_DISCHARGE_FEE_CREDITS = 1000;
export const MAX_ACTIVE_LEGACY_DOCTRINES = 2;
export const PROMOTE_CREW_MIN_MORALE = 80;
export const RETAIN_ALL_RETIRED_CAPTAINS = true;

// Captain.xp is a 32-bit Int; XP past it is not kept (Level 10 is reached long before).
export const MAX_CAPTAIN_XP = 2_147_483_647;

// Captain XP per verified claim. A mission's XP is set by its signed offer, never by the client:
// passage 100 + 40 x hexes + 10 x berths, research 120 + 50 x hexes (its one surveyor earns no berth XP), charting 120 + 50 x hexes, gather 150 + 60 x route hexes
// (origin to source plus source to destination), convoy escort, bounty and assault 150 + 60 x hexes, survivor passage 60 + 40 x hexes + 10 x survivors
// (its berths); times SPEED_BONUS_XP_MULT when the claim earned
// the engine's speed bonus. Charts award a flat amount the first time each is registered or claimed.
export const MISSION_XP = Object.freeze({
  MISSION_TYPE_PASSAGE: Object.freeze({ base: 100, perHex: 40, perBerth: 10 }),
  MISSION_TYPE_RESEARCH: Object.freeze({ base: 120, perHex: 50, perBerth: 0 }),
  MISSION_TYPE_GATHER: Object.freeze({ base: 150, perHex: 60, perBerth: 0 }),
  MISSION_TYPE_CHARTING: Object.freeze({ base: 120, perHex: 50, perBerth: 0 }),
  MISSION_TYPE_CONVOY_ESCORT: Object.freeze({ base: 150, perHex: 60, perBerth: 0 }),
  // The design gives a bounty no figures of its own: the convoy escort's, tunable.
  MISSION_TYPE_BOUNTY: Object.freeze({ base: 150, perHex: 60, perBerth: 0 }),
  MISSION_TYPE_RESCUE_PASSAGE: Object.freeze({ base: 60, perHex: 40, perBerth: 10 }),
  // A bounty's figures.
  MISSION_TYPE_BORDER_SKIRMISH: Object.freeze({ base: 150, perHex: 60, perBerth: 0 }),
  MISSION_TYPE_OPEN_ASSAULT: Object.freeze({ base: 150, perHex: 60, perBerth: 0 })
});
export const SPEED_BONUS_XP_MULT = 1.25;
export const PLANET_CHART_XP = 35;
export const SYSTEM_CHART_XP = 150;

// A gather offer's `distance_hexes` is only origin to destination; its route, which the XP is paid
// on, is what the engine sized the signed time limit from: route x 5 min + 5 min of mining
// (eotha-rtse `gather_duration_limit_ms`). Under Dead Reckoning the engine multiplies that whole limit, so a limit that is a
// whole multiple of the scaled step is read as scaled: where both readings fit, that is the shorter route.
export const GATHER_DURATION_PER_HEX_MS = 300_000;
export const GATHER_MINING_ALLOWANCE_MS = 300_000;

export function gatherRouteHexes(offer) {
  const skillMult = TRAITS.H5_DEAD_RECKONING.ship.mission_time_mult.add;
  const mult = offer.duration_limit_ms % Math.round(GATHER_DURATION_PER_HEX_MS * skillMult) === 0 ? skillMult : 1;
  const route = Math.floor((offer.duration_limit_ms - Math.round(GATHER_MINING_ALLOWANCE_MS * mult)) / Math.round(GATHER_DURATION_PER_HEX_MS * mult));
  return Number.isFinite(route) ? Math.max(0, route) : 0;
}

// Captain XP for completing `offer` with the verified `claim`: a claim of a type with a speed bonus paid above the
// offer's reward earned it. A convoy escort paid above its offer earned the ambush bonus instead, which pays credits
// only: the fight itself earned its XP when it settled. A type without an XP row earns nothing.
export function missionXp(offer, claim) {
  const row = MISSION_XP[offer.type];
  if (!row) return 0;
  const hexes = offer.type === 'MISSION_TYPE_GATHER' ? gatherRouteHexes(offer) : offer.distance_hexes;
  const base = row.base + row.perHex * hexes + row.perBerth * offer.required_berths;
  return hasSpeedBonus(offer.type) && claim.rewardCredits > offer.reward_credits ? Math.floor(base * SPEED_BONUS_XP_MULT) : base;
}

const roundTo50 = (value) => Math.round(value / 50) * 50;

// Cumulative XP needed to reach `level` (1..MAX_CAPTAIN_LEVEL): round_to_50(180 x (L - 1)^1.75).
export function xpRequiredForLevel(level) {
  return roundTo50(180 * (level - 1) ** 1.75);
}

export const LEVEL_XP = Object.freeze(
  Array.from({ length: MAX_CAPTAIN_LEVEL }, (_, i) => xpRequiredForLevel(i + 1))
);

// The level `xp` has reached, never above the cap.
export function levelForXp(xp) {
  let level = 1;
  while (level < MAX_CAPTAIN_LEVEL && xp >= LEVEL_XP[level]) level++;
  return level;
}

// One trait point per level from 2 to MAX_CAPTAIN_LEVEL.
export const traitPointsForLevel = (level) => Math.max(0, Math.min(level, MAX_CAPTAIN_LEVEL) - 1);

export const RETIREMENT_TIERS = Object.freeze({
  EARLY_DISCHARGE: 'EARLY_DISCHARGE',
  HONORS: 'HONORS',
  MASTER: 'MASTER'
});

// The retirement a captain at `level` can take: the cap is a master retirement, HONORS_RETIRE_MIN_LEVEL
// and above an honors one, anything below an early discharge.
export const retirementTierForLevel = (level) =>
  level >= MAX_CAPTAIN_LEVEL ? RETIREMENT_TIERS.MASTER
    : level >= HONORS_RETIRE_MIN_LEVEL ? RETIREMENT_TIERS.HONORS
      : RETIREMENT_TIERS.EARLY_DISCHARGE;

export const retirementFeeCredits = (tier) => (tier === RETIREMENT_TIERS.EARLY_DISCHARGE ? EARLY_DISCHARGE_FEE_CREDITS : 0);

export const SUCCESSOR_TYPES = Object.freeze({ ACADEMY_RECRUIT: 'ACADEMY_RECRUIT', PROMOTED_CREW: 'PROMOTED_CREW' });
export const ASSIGNMENT_STATUS_RETIRED_IDLE = 'RETIRED_IDLE';
export const ACADEMY_RECRUIT_NAME = 'Academy Recruit';

export const BRANCHES = Object.freeze(['HELMSMAN', 'ASTROGATION', 'COMMAND']);

// `ship` lists the ship attribute effects computeShipAttributes folds in (`mult` multiplies, `add`
// adds, `set` replaces); `hullBudgetBonus` raises the hull subsystem budget; `crew` holds the terms it sets for crew
// (see traitCrewTerms). A trait's terms on payouts, reputation, mission slots and hiring are
// SKILL_TERMS (src/config/pilot-quirks.js), by trait id.
const trait = (id, name, branch, tier, summary, effects = {}) =>
  Object.freeze({
    id,
    name,
    branch,
    tier,
    summary,
    ship: Object.freeze(effects.ship ?? {}),
    hullBudgetBonus: effects.hullBudgetBonus ?? 0,
    crew: Object.freeze(effects.crew ?? {})
  });

// A basis-point term of a combat skill, as the percentage its text shows.
const skillPct = (id, term) => SKILL_TERMS[id][term] / 100;

export const TRAITS = Object.freeze(Object.fromEntries([
  trait('H1_TRIM_THRUSTERS', 'Trim Thrusters', 'HELMSMAN', 1, '+8% max speed and -20% docking and undocking time',
    { ship: { max_speed_mps: { mult: 1.08 }, docking_time_mult: { mult: 0.8 } } }),
  trait('H7_BREAK_TURN', 'Break Turn', 'HELMSMAN', 1,
    `${skillPct('H7_BREAK_TURN', 'evasiveDamageCutBp')}% less damage taken in Evasive and Disengage`),
  trait('H3_BULKHEAD_PACKING', 'Bulkhead Packing', 'HELMSMAN', 1, '+15% cargo capacity',
    { ship: { cargo_capacity_m3: { mult: 1.15 } } }),
  trait('H4_MODULAR_CABINS', 'Modular Cabins', 'HELMSMAN', 2, '+2 passenger berths and +10% pay on passenger missions',
    { ship: { passenger_capacity: { add: 2 } } }),
  trait('H5_DEAD_RECKONING', 'Dead Reckoning', 'HELMSMAN', 2, '+15% mission time limits; speed bonus threshold 55%',
    { ship: { mission_time_mult: { add: 1.15 }, speed_bonus_threshold: { add: 0.55 } } }),
  trait('H6_FLEET_CAPTAIN', 'Fleet Quartermaster', 'HELMSMAN', 3,
    '+2 hull subsystem budget points, +1 active crew slot and +1 passenger berth',
    { ship: { passenger_capacity: { add: 1 } }, hullBudgetBonus: 2, crew: { crewSlots: 1 } }),
  trait('S1_LONG_BASELINE', 'Long-Baseline Array', 'ASTROGATION', 1,
    '+40% radar and identification range; distress calls stay listed until they end',
    { ship: { radar_range_m: { mult: 1.4 }, identification_range_m: { mult: 1.4 }, distress_memory: { set: true } } }),
  trait('S2_PULSE_CYCLING', 'Pulse Cycling', 'ASTROGATION', 1, '-15% sensor cooldown and +20% sensor range',
    { ship: { sensor_cooldown_mult: { mult: 0.85 }, sensor_range_m: { mult: 1.2 } } }),
  trait('S7_FIRING_SOLUTION', 'Firing Solution', 'ASTROGATION', 1,
    `+${skillPct('S7_FIRING_SOLUTION', 'openingDamageBonusBp')}% weapon damage in the first two beats of a fight against an identified ship`),
  trait('S4_DEEP_SURVEYOR', 'Deep Surveyor', 'ASTROGATION', 2, '+25% research and charting mission pay and chart sales'),
  trait('S5_PROSPECTOR_EYE', "Prospector's Eye", 'ASTROGATION', 2, '+20% gather mission pay, +15% station ore sales and +10% extraction rate',
    { ship: { extraction_rate_mult: { mult: 1.1 } } }),
  trait('S6_ASTROGATOR_PRIME', 'Astrogator Prime', 'ASTROGATION', 3, '+1 research or gather mission slot and -35% station cooldown after completing a mission'),
  trait('C1_HARD_BARGAINER', 'Hard Bargainer', 'COMMAND', 1, '-15% crew wage shares and -25% signing bonuses',
    { crew: { wageMult: 0.85, signingMult: 0.75 } }),
  trait('C2_SHORE_CONTACTS', 'Shore Contacts', 'COMMAND', 1, '+10 starting crew morale and -25% morale decay',
    { crew: { startMorale: 10, moraleDecayMult: 0.75 } }),
  trait('C7_BATTLE_STATIONS', 'Battle Stations', 'COMMAND', 1,
    'Crew orders cost 15% less energy and can be given from 40 morale instead of 50'),
  trait('C4_FACTION_ENVOY', 'Faction Envoy', 'COMMAND', 2, '+50% standing from every mission that gives standing; +15 standing with a faction for winning a fight against its rival\'s patrol'),
  trait('C5_SMUGGLER_HOLD', "Smuggler's Compartment", 'COMMAND', 2,
    '-18% customs inspection chance; caught about 30% less often when inspected; sensor signature up to 13% smaller; routine scans do not find up to 10 m3 of covert cargo or 1 covert passenger',
    { ship: { stealth_rating: { add: 0.15 }, inspection_shield_m3: { add: 10 }, inspection_shield_passengers: { add: 1 } } }),
  trait('C6_SHADOW_BROKER', 'Shadow Broker', 'COMMAND', 3, '+20% covert payouts, frontier Master hires, no crew intel leaks')
].map((t) => [t.id, t])));

export const TRAIT_IDS = Object.freeze(Object.keys(TRAITS));

// The Tier III capstone a captain holding `traitIds` has unlocked, or null. A captain's nine points
// cannot pay for two capstones, so there is at most one.
export const capstoneOf = (traitIds) => traitIds.find((id) => TRAITS[id]?.tier === 3) ?? null;

// Legacy Doctrines: a perk a retired captain's slot holds for the pilot's whole account while it is
// active, whoever commands. An honors retirement unlocks a Tier I doctrine, a master retirement Tier I
// or II (the same three perks, twice as strong). `ship` and `crew` work like a trait's; `xpMult` scales
// the Captain XP a claim awards (src/lib/captain.js awardCaptainXp).
const doctrine = (id, name, tier, summary, effects = {}) =>
  Object.freeze({
    id,
    name,
    tier,
    summary,
    ship: Object.freeze(effects.ship ?? {}),
    crew: Object.freeze(effects.crew ?? {}),
    xpMult: effects.xpMult ?? 1
  });

export const LEGACY_DOCTRINES = Object.freeze(Object.fromEntries([
  doctrine('LEGACY_DOCKING_SPEED', 'Legacy Docking Speed', 1, '-10% docking and undocking duration',
    { ship: { docking_time_mult: { mult: 0.9 } } }),
  doctrine('LEGACY_XP_BOOST', 'Legacy Tutelage', 1, '+10% Captain XP for every successor', { xpMult: 1.1 }),
  doctrine('LEGACY_WAGE_CUT', 'Legacy Loyalty', 1, '-10% crew wage shares', { crew: { wageMult: 0.9 } }),
  doctrine('LEGACY_DOCKING_SPEED_II', 'Legacy Docking Speed II', 2, '-20% docking and undocking duration',
    { ship: { docking_time_mult: { mult: 0.8 } } }),
  doctrine('LEGACY_XP_BOOST_II', 'Legacy Tutelage II', 2, '+20% Captain XP for every successor', { xpMult: 1.2 }),
  doctrine('LEGACY_WAGE_CUT_II', 'Legacy Loyalty II', 2, '-20% crew wage shares', { crew: { wageMult: 0.8 } })
].map((d) => [d.id, d])));

export const LEGACY_DOCTRINE_IDS = Object.freeze(Object.keys(LEGACY_DOCTRINES));

// The doctrine tiers a retirement tier unlocks: none for an early discharge.
export const doctrineTierLimit = (retirementTier) =>
  retirementTier === RETIREMENT_TIERS.MASTER ? 2 : retirementTier === RETIREMENT_TIERS.HONORS ? 1 : 0;

// The Captain XP multiplier of the doctrines among `effectIds`.
export const doctrineXpMult = (effectIds) =>
  effectIds.reduce((mult, id) => mult * (LEGACY_DOCTRINES[id]?.xpMult ?? PILOT_QUIRKS[id]?.xpMult ?? 1), 1);

// Trait ids from a stored `unlockedTraits` value, unknown or repeated entries dropped.
export function knownTraits(value) {
  return Array.isArray(value) ? [...new Set(value.filter((id) => Object.hasOwn(TRAITS, id)))] : [];
}

export const pointsInBranch = (traitIds, branch) => traitIds.filter((id) => TRAITS[id]?.branch === branch).length;

// Points that must already be spent in the trait's branch before it can be unlocked.
export const requiredPointsInBranch = (tier) => (tier >= 3 ? TIER_3_BRANCH_PREREQ : tier === 2 ? TIER_2_BRANCH_PREREQ : 0);

// Why a captain at `level` holding `traitIds` cannot unlock `traitId`, as `{ code, ...details }`, or
// null when it can.
export function traitUnlockRefusal(traitId, { level, traitIds }) {
  const t = TRAITS[traitId];
  if (!t) return { code: 'unknown_trait' };
  if (traitIds.includes(traitId)) return { code: 'trait_already_unlocked' };
  const required = requiredPointsInBranch(t.tier);
  const current = pointsInBranch(traitIds, t.branch);
  if (current < required) return { code: 'prerequisite_not_met', requiredPointsInBranch: required, currentPoints: current };
  const available = traitPointsForLevel(level) - traitIds.length;
  if (available < 1) return { code: 'no_trait_points', traitPointsAvailable: Math.max(0, available) };
  return null;
}

// The hull subsystem budget points the traits add.
export const traitHullBudgetBonus = (traitIds) => traitIds.reduce((sum, id) => sum + (TRAITS[id]?.hullBudgetBonus ?? 0), 0);

// Limits on attributes the traits and the crew move: Mach 1 is the engine's top speed, stealth is a
// fraction, and the engine clamps docking time, extraction rate and tuning tolerance to these ranges.
export const ATTRIBUTE_CEILINGS = { max_speed_mps: 343, stealth_rating: 1, extraction_rate_mult: 3, tuning_tolerance_hz: 250 };
export const ATTRIBUTE_FLOORS = { docking_time_mult: 0.5, extraction_rate_mult: 0.5, tuning_tolerance_hz: 50 };

// Arithmetic on attributes is rounded to this many decimals so 0.8 + 0.15 signs as 0.95.
const round6 = (value) => Math.round(value * 1e6) / 1e6;

// What the crew terms of `traitIds` (a captain's trait ids and its active Legacy Doctrines' ids) add up to: `crewSlots` extra active crew, `wageMult` and
// `signingMult` on crew wage shares and signing bonuses, `startMorale` added to new crew's morale and
// `moraleDecayMult` on every morale loss.
export function traitCrewTerms(traitIds) {
  const terms = { crewSlots: 0, wageMult: 1, signingMult: 1, startMorale: 0, moraleDecayMult: 1 };
  for (const id of traitIds) {
    const crew = TRAITS[id]?.crew ?? LEGACY_DOCTRINES[id]?.crew ?? PILOT_QUIRKS[id]?.crew ?? {};
    terms.crewSlots += crew.crewSlots ?? 0;
    terms.wageMult *= crew.wageMult ?? 1;
    terms.signingMult *= crew.signingMult ?? 1;
    terms.startMorale += crew.startMorale ?? 0;
    terms.moraleDecayMult *= crew.moraleDecayMult ?? 1;
  }
  return terms;
}

// The ship effects of `traitIds` as `[attribute, { mult } | { add } | { set }]` entries.
export const traitShipEffects = (traitIds) => traitIds.flatMap((id) => Object.entries(TRAITS[id]?.ship ?? LEGACY_DOCTRINES[id]?.ship ?? PILOT_QUIRKS[id]?.ship ?? {}));

// Folds `effects` (`[attribute, { mult } | { add } | { set }]` entries, from the traits and the crew) into
// `attributes` (mutated and returned), multipliers before additions so an addition is never scaled. An addition to an
// attribute the ship does not carry starts from 0, its value on the wire. `set` is for a flag: the value is taken as
// it is, outside the limits.
export function applyShipEffects(attributes, effects) {
  const touched = new Set();
  for (const [attr, { mult }] of effects) {
    if (mult !== undefined) { attributes[attr] *= mult; touched.add(attr); }
  }
  for (const [attr, { add }] of effects) {
    if (add !== undefined) { attributes[attr] = (attributes[attr] ?? 0) + add; touched.add(attr); }
  }
  for (const attr of touched) {
    attributes[attr] = round6(Math.max(ATTRIBUTE_FLOORS[attr] ?? -Infinity, Math.min(attributes[attr], ATTRIBUTE_CEILINGS[attr] ?? Infinity)));
  }
  for (const [attr, { set }] of effects) {
    if (set !== undefined) attributes[attr] = set;
  }
  return attributes;
}
