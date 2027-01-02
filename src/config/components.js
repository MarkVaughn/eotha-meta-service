import { applyShipEffects, traitHullBudgetBonus, traitShipEffects } from './captain.js';
import { HEALTH_SCALED_ATTRIBUTES, MIN_COMPONENT_HEALTH_PCT, REPAIR_CREDITS_PER_PCT, REPAIR_LIST_PRICE_SHARE, crewCustomsMults, healthFactor, repairCost } from './customs.js';
import {
  QUALITY_ATTRIBUTE_CEILINGS,
  QUALITY_BASE_ATTRIBUTE_MULTS,
  QUALITY_EFFECTIVENESS,
  QUALITY_HYPER_JUMP_RETURN_MS_BY_TIER,
  QUALITY_INVERSE_ATTRIBUTES,
  QUALITY_LANDER_SEATS_BY_TIER,
  QUALITY_SCALED_ATTRIBUTES,
  QUALITY_TIER_ATTRIBUTES,
  DEFAULT_QUALITY,
  advancedMechanicsActive,
  gateOutfittingCapabilities,
  normalizeQuality
} from './outfitting.js';
import { LIFE_SUPPORT_BERTHS_BY_TIER, crewCapabilityFlags, engineerJuryRigTypes, innateJuryRigTypes, crewResists, crewShipEffects, crewQuirkShipEffects, innateShipEffects, withCaptain } from './crew.js';
import { quirkCredits } from './pilot-quirks.js';

export const COMPONENT_TYPES = [
  'HULL', 'RADAR', 'CARGO', 'STEALTH', 'SHIELDS', 'WEAPONS', 'ENERGY', 'COMMS', 'ENGINES', 'LIFE_SUPPORT', 'SENSORS', 'LANDER', 'HARVESTER'
];

// Essential components have a minimum tier of 1 (cannot be unequipped); optional
// components may be set to Tier 0 (unequipped, costing 0 hull budget points).
export const ESSENTIAL_COMPONENTS = ['HULL', 'ENGINES', 'ENERGY', 'RADAR', 'LIFE_SUPPORT', 'SENSORS', 'HARVESTER'];
export const OPTIONAL_COMPONENTS = ['SHIELDS', 'WEAPONS', 'CARGO', 'STEALTH', 'COMMS', 'LANDER'];

export const MIN_TIER = 1;
export const MAX_TIER = 5;

// Credits charged to reach a tier from the one below it, for every component type.
// Upgrading across several tiers costs the sum of each step (e.g. 1 -> 3 = 750 + 2000).
// Design assumption: a single flat table, not per-component pricing.
export const TIER_UPGRADE_COST = { 1: 250, 2: 750, 3: 2000, 4: 5000, 5: 12000 };

// The Planetary Lander has three tiers and is priced on its own table: 500, 2000 and 6000 credits.
export const LANDER_TIER_UPGRADE_COST = { 1: 500, 2: 2000, 3: 6000 };

// The highest tier of a component type that has fewer than MAX_TIER tiers (the lander stops at 3).
const MAX_TIER_BY_TYPE = { LANDER: 3 };

export function maxTierOf(componentType) {
  return MAX_TIER_BY_TYPE[componentType] ?? MAX_TIER;
}

// No component other than the hull may be fitted more than this many tiers above the hull: a hull 2 ship tops out at
// tier 3 weapons and shields, a hull 4 one at tier 5.
export const HULL_TIER_COMPONENT_HEADROOM = 1;

/** The highest tier any component other than the hull may be fitted at on a hull of `hullTier`. */
export function maxComponentTierForHull(hullTier) {
  const tier = Math.min(MAX_TIER, Math.max(MIN_TIER, Math.round(hullTier || MIN_TIER)));
  return Math.min(MAX_TIER, tier + HULL_TIER_COMPONENT_HEADROOM);
}

// Credits to take `componentType` from `fromTier` to `toTier`; a type without its own table uses the flat one.
// A tier the component does not have is a programming error, never a price.
export function upgradeCost(fromTier, toTier, componentType) {
  const table = componentType === 'LANDER' ? LANDER_TIER_UPGRADE_COST : TIER_UPGRADE_COST;
  let cost = 0;
  for (let tier = fromTier + 1; tier <= toTier; tier++) {
    if (table[tier] === undefined) throw new RangeError(`${componentType ?? 'component'} has no tier ${tier}`);
    cost += table[tier];
  }
  return cost;
}

/**
 * The credits a missing healthPct point of a `componentType` at `tier` costs to repair: REPAIR_LIST_PRICE_SHARE of
 * its list price (upgradeCost from tier 0, before quality and standing), at least REPAIR_CREDITS_PER_PCT. A tier the
 * component does not have is held to the ones it has.
 */
export function repairCreditsPerPct(componentType, tier) {
  const listTier = Math.min(maxTierOf(componentType), Math.max(MIN_TIER, Number.isInteger(tier) ? tier : MIN_TIER));
  return Math.max(REPAIR_CREDITS_PER_PCT, Math.round(upgradeCost(0, listTier, componentType) * REPAIR_LIST_PRICE_SHARE));
}

/**
 * What POST /ship/repair charges a `componentType` at `tier` and `healthPct` now: `repairCreditsPerPct` credits per
 * missing point and `repairCost` credits to restore it to 100. An absent part (Tier 0) is never repaired, so both are 0.
 * The loadout quotes these per component and the repair route charges `repairCost`, so the quote is the charge. A pilot
 * quirk among `traits` takes its share off `repairCost`.
 */
export function repairQuote(componentType, tier, healthPct, traits = []) {
  if (!(tier > 0)) return { repairCreditsPerPct: 0, repairCost: 0 };
  const creditsPerPct = repairCreditsPerPct(componentType, tier);
  return { repairCreditsPerPct: creditsPerPct, repairCost: quirkCredits(repairCost(healthPct, creditsPerPct), traits, 'repairCostMult') };
}

// Components a ship has unless one is installed: a missing or invalid entry means none (Tier 0), not Tier 1.
// A lander must never materialize on a ship that has not bought one.
export const ABSENT_BY_DEFAULT = ['LANDER'];

// Nominal/baseline values used for optional components at Tier 0 (unequipped);
// any attribute not listed here defaults to 0 when its component is Tier 0.
export const ZERO_TIER_OVERRIDES = {
  signature_dissipation_rate: 1.0,
  sensor_cooldown_mult: 1.0
};

// Attributes that follow the fitted part's own tier, never the one an overdrive lifts it to.
const FITTED_TIER_ATTRIBUTES = ['hyper_jump_return_ms'];

// Attribute values indexed by tier (index 0 = Tier 1), of a Basic part where the grade has its own table
// (QUALITY_TIER_ATTRIBUTES).
export const TIER_TABLE = {
  HULL: {
    max_hull_hp: [100, 250, 500, 1000, 2000],
    dry_mass_kg: [1000, 1500, 2200, 3000, 4000],
    hull_tier: [1, 2, 3, 4, 5]
  },
  SHIELDS: {
    max_shield_hp: [50, 120, 250, 500, 1000],
    shield_regen_rate: [5, 10, 20, 35, 50],
    // The energy the shields add to a combat stance's cost each beat (ShipAttributes field 44), before the stance's own
    // share and cap, which are the engine's. Quality, health, captain and crew do not change it.
    shield_energy_draw: [0, 6, 10, 25, 45],
    // The effective tier of the fitted shields, the one the values above are taken from (ShipAttributes field 45); 0
    // without shields. Quality, health, captain and crew do not change it.
    shield_tier: [1, 2, 3, 4, 5]
  },
  RADAR: {
    radar_range_m: [500, 1000, 1800, 2500, 4000],
    identification_range_m: [150, 350, 700, 1100, 2000]
  },
  // cargo_tier 2 and up has liquid storage tanks (eotha-contracts ShipAttributes field 34).
  CARGO: { cargo_capacity_m3: [20.0, 40.0, 80.0, 160.0, 320.0], cargo_tier: [1, 2, 3, 4, 5] },
  STEALTH: {
    stealth_rating: [0.0, 0.2, 0.4, 0.6, 0.8],
    signature_dissipation_rate: [1.0, 1.25, 1.5, 1.8, 2.2]
  },
  WEAPONS: {
    weapon_dps: [10, 25, 50, 100, 200],
    weapon_range_m: [300, 450, 600, 800, 1000],
    // As shield_energy_draw, for the weapons (ShipAttributes field 43).
    weapon_energy_draw: [0, 10, 20, 40, 75]
  },
  ENERGY: {
    energy_capacity: [100, 200, 400, 800, 1500],
    // Per second; the engine counts four seconds to a combat beat.
    energy_regen_rate: [10, 15, 21.875, 31.25, 56.25]
  },
  COMMS: { comms_range_m: [1000, 2500, 5000, 10000, 25000] },
  // hyper_jump_return_ms is set by grade and tier together, and left out of the attributes while it is 0.
  ENGINES: { max_speed_mps: [20, 40, 85, 170, 343], hyper_jump_return_ms: QUALITY_HYPER_JUMP_RETURN_MS_BY_TIER.BASIC },
  LIFE_SUPPORT: { passenger_capacity: LIFE_SUPPORT_BERTHS_BY_TIER },
  SENSORS: {
    // sensor_range_m is the effective planet scan range: this table at the final (health-capped) sensor_tier, times the
    // quality, captain trait and science crew bonuses. Health only caps the tier. The resource sweep reaches farther on
    // the engine's own table, scaled by sensor_range_m over this table's value; no attribute carries it.
    sensor_range_m: [15, 30, 60, 120, 250],
    sensor_cooldown_mult: [1.0, 0.85, 0.7, 0.55, 0.4],
    sensor_tier: [1, 2, 3, 4, 5]
  },
  // Away-team members the lander carries and its tier (eotha-contracts ShipAttributes fields 31 and 32); 0 on the
  // wire means no lander, which is what Tier 0 (unequipped) yields.
  LANDER: {
    lander_capacity: QUALITY_LANDER_SEATS_BY_TIER.BASIC,
    lander_tier: [1, 2, 3]
  },
  // The extraction harvester every ship carries (eotha-contracts ShipAttributes field 33); tier 2 and up distils a
  // comet's cryogenic liquids. Its tier sets no extraction rate or tuning window here: the engine takes the level's
  // mining speed from harvester_tier. Its grade multiplies extraction_rate_mult (QUALITY_BASE_ATTRIBUTE_MULTS).
  HARVESTER: { harvester_tier: [1, 2, 3, 4, 5] }
};

export function isValidTier(tier) {
  return Number.isInteger(tier) && tier >= 0 && tier <= MAX_TIER;
}

export function defaultComponents() {
  const defaultTiers = {
    HULL: 1, ENGINES: 1, ENERGY: 1, RADAR: 1, LIFE_SUPPORT: 1, SENSORS: 1, CARGO: 1, HARVESTER: 1,
    SHIELDS: 0, WEAPONS: 0, STEALTH: 0, COMMS: 0, LANDER: 0
  };
  return COMPONENT_TYPES.map((type) => ({ type, tier: defaultTiers[type], quality: DEFAULT_QUALITY, healthPct: 100 }));
}

// Hull tier caps the combined tier points of all other installed subsystems.
// Explicit table (not derived from the component count) so adding a component cannot
// silently change balance; Tier 1 fits the default loadout (7 Tier 1 subsystems).
export const HULL_BUDGETS = [7, 11, 19, 28, 37];

// Only hull tier and captain traits set the installed subsystem budget. Engineer overdrive is
// effective operation of selected components, not extra points or persisted upgrades.
export function hullBudget(hullTier, traits = []) {
  const tier = Math.min(5, Math.max(1, Math.round(hullTier || 1)));
  return HULL_BUDGETS[tier - 1] + traitHullBudgetBonus(traits);
}

export function totalSubsystemPoints(components = []) {
  return components
    .filter((c) => COMPONENT_TYPES.includes(c?.type) && c.type !== 'HULL')
    .reduce((sum, c) => sum + (Number.isInteger(c.tier) ? c.tier : 0), 0);
}

/** Passengers aboard bounded to 0..capacity; anything that is not a whole number counts as 0. */
export function clampPassengers(count, capacity) {
  if (!Number.isInteger(count) || count < 0) return 0;
  return Math.min(count, Math.max(0, Math.floor(capacity)));
}

// Attributes no component tier sets: their values before a part's grade, captain traits and crew (eotha-contracts
// ShipAttributes fields 21-23, 25-30 and 39, matching the engine's `ShipAttributes::tier_one()`).
// mission_time_mult and speed_bonus_threshold (fields 37 and 38) are not among them: they are signed only for a captain
// skill that sets them, and their absence reads as 0 on the wire.
export const BASE_ATTRIBUTES = {
  docking_time_mult: 1.0,
  extraction_rate_mult: 1.0,
  tuning_tolerance_hz: 100.0,
  ion_fog_shield_resist: 0,
  node_interference_resist: 0,
  crew_capability_flags: 0,
  covert_exposure_mult: 1.0,
  customs_evasion_mult: 1.0,
  citadel_inspection_mult: 1.0,
  bribe_cost_mult: 1.0
};

/**
 * The berths still free on a ship with `attributes` (computeShipAttributes): its capacity less the
 * passengers and the active crew aboard, as the engine computes them from the same attributes.
 */
export function freeBerths(attributes) {
  return Math.max(0, Math.floor(attributes.passenger_capacity) - attributes.passengers_aboard - attributes.crew_aboard);
}

/**
 * The `harvester_health_pct` a token signs (eotha-contracts ShipAttributes field 36) for a harvester at `healthPct`:
 * whole percent from MIN_COMPONENT_HEALTH_PCT to 100; a missing or invalid one is whole.
 */
export const harvesterHealthPct = (healthPct) =>
  Number.isFinite(healthPct) ? Math.min(100, Math.max(MIN_COMPONENT_HEALTH_PCT, Math.round(healthPct))) : 100;

/**
 * Deterministically derive ship attributes from a list of `{ type, tier }`
 * components. Missing components (and invalid tiers) default to Tier 1, except a LANDER, which defaults to none (Tier 0). A component's `quality` (default BASIC)
 * scales the performance attributes it sets by the grade's effectiveness, and picks the berths (LIFE_SUPPORT), the
 * away-team seats (LANDER) and the mining speed (HARVESTER) from the grade's tables (src/config/outfitting.js), and its
 * `healthPct` (default 100) scales the attributes it sets (HEALTH_SCALED_ATTRIBUTES), both before captain traits
 * and crew are folded in. Below 50% health its advanced mechanics are off: SENSORS drops to sensor_tier 1 (and
 * sensor_range_m to that tier's base, still scaled by quality) and
 * the reserved outfitting capability bits it owns clear (crew capability bits are not gated by damage). `passengersAboard` is the
 * ship's persisted manifest count; it is clamped to the life support's passenger_capacity.
 * `traits` are the effect ids in force: the captain's unlocked trait ids, the active Legacy Doctrines'
 * ids and a promoted captain's innate class (innateEffectId), whose ship effects are folded in
 * (src/config/captain.js, src/config/crew.js), and `activeCrew` the crew aboard, whose class effects
 * are too and which occupy `crew_aboard` of the berths (src/config/crew.js).
 */
export function computeShipAttributes(components = [], passengersAboard = 0, traits = [], activeCrew = []) {
  const tiers = {};
  const health = {};
  const healthPct = {};
  const quality = {};
  for (const c of components) {
    if (COMPONENT_TYPES.includes(c?.type)) {
      tiers[c.type] = c.tier;
      health[c.type] = healthFactor(c.healthPct);
      healthPct[c.type] = c.healthPct;
      quality[c.type] = normalizeQuality(c.quality);
    }
  }

  const overdrive = new Set([...engineerJuryRigTypes(activeCrew), ...innateJuryRigTypes(traits)]);
  const attributes = {};
  for (const type of COMPONENT_TYPES) {
    const floor = OPTIONAL_COMPONENTS.includes(type) ? 0 : MIN_TIER;
    const raw = tiers[type];
    const storedTier = Number.isInteger(raw) && raw >= floor && raw <= maxTierOf(type) ? raw : (ABSENT_BY_DEFAULT.includes(type) ? 0 : MIN_TIER);
    // An absent/unequipped optional component never materializes through an Engineer's effect.
    const tier = storedTier > 0 && overdrive.has(type) ? Math.min(storedTier + 1, MAX_TIER) : storedTier;
    for (const [attr, basicValues] of Object.entries(TIER_TABLE[type])) {
      const values = QUALITY_TIER_ATTRIBUTES[type]?.[attr]?.[quality[type] ?? DEFAULT_QUALITY] ?? basicValues;
      const attrTier = FITTED_TIER_ATTRIBUTES.includes(attr) ? storedTier : tier;
      attributes[attr] = attrTier === 0 ? (ZERO_TIER_OVERRIDES[attr] ?? 0) : values[attrTier - 1];
      if (tier > 0) {
        const effectiveness = QUALITY_EFFECTIVENESS[quality[type] ?? 'BASIC'];
        if (QUALITY_SCALED_ATTRIBUTES[type]?.includes(attr)) attributes[attr] *= effectiveness;
        else if (QUALITY_INVERSE_ATTRIBUTES[type]?.includes(attr)) attributes[attr] /= effectiveness;
        const ceiling = QUALITY_ATTRIBUTE_CEILINGS[attr];
        if (ceiling !== undefined && attributes[attr] > ceiling) attributes[attr] = ceiling;
      }
      if (HEALTH_SCALED_ATTRIBUTES[type]?.includes(attr)) attributes[attr] *= health[type] ?? 1;
    }
  }
  // Tier-driven mechanics of a component below 50% health are off until it is repaired.
  if (!advancedMechanicsActive(healthPct.SENSORS)) {
    attributes.sensor_tier = MIN_TIER;
    attributes.sensor_range_m = TIER_TABLE.SENSORS.sensor_range_m[MIN_TIER - 1] * QUALITY_EFFECTIVENESS[quality.SENSORS];
  }
  // Absent reads as 0 on the wire: the engine's own time.
  if (!attributes.hyper_jump_return_ms) delete attributes.hyper_jump_return_ms;
  Object.assign(attributes, BASE_ATTRIBUTES);
  for (const [type, byAttribute] of Object.entries(QUALITY_BASE_ATTRIBUTE_MULTS)) {
    for (const [attr, byGrade] of Object.entries(byAttribute)) attributes[attr] *= byGrade[quality[type] ?? DEFAULT_QUALITY];
  }
  applyShipEffects(attributes, [...traitShipEffects(traits), ...innateShipEffects(traits), ...crewShipEffects(activeCrew), ...crewQuirkShipEffects(withCaptain(activeCrew, traits))]);
  Object.assign(attributes, crewResists(activeCrew), crewCustomsMults(activeCrew, traits), { crew_capability_flags: gateOutfittingCapabilities(crewCapabilityFlags(activeCrew), healthPct) });
  attributes.harvester_health_pct = harvesterHealthPct(healthPct.HARVESTER);
  attributes.crew_aboard = activeCrew.length;
  attributes.passengers_aboard = clampPassengers(passengersAboard, attributes.passenger_capacity - attributes.crew_aboard);
  return attributes;
}
