// Outfitting (redesign Epic 1): quality grades, the 50% health rule for advanced mechanics, and the
// pricing engine. Pure data and functions; the route is src/routes/ship/index.js, and for exotic blueprints
// src/routes/game/exotic.js. What a dock stocks is src/lib/outfitting-station.js.
import { createHash } from 'node:crypto';
import { LIFE_SUPPORT_BERTHS_BY_TIER } from './crew.js';

// --- Quality grades -------------------------------------------------------------------------------------

// The contracts' QualityGrade, in ascending order of quality. A component without a (valid) stored grade
// is BASIC, which is also what every row that predates the column was grandfathered as.
export const QUALITY_GRADES = Object.freeze(['CHEAP', 'BASIC', 'ARTISAN', 'EXOTIC']);
export const DEFAULT_QUALITY = 'BASIC';

export const isQualityGrade = (quality) => QUALITY_GRADES.includes(quality);
export const normalizeQuality = (quality) => (isQualityGrade(quality) ? quality : DEFAULT_QUALITY);
export const qualityRank = (quality) => QUALITY_GRADES.indexOf(normalizeQuality(quality));

// EXOTIC (eotha-contracts 1.88.0) is never sold or stocked: a part becomes exotic only by an exotic blueprint
// (src/lib/exotic.js), and stays exotic when its tier is raised.
export const EXOTIC_QUALITY = 'EXOTIC';
// What an exotic part adds to what its grade scales, in percent, and the share of a fight's wear it takes.
export const EXOTIC_BONUS_PCT = 35;
export const EXOTIC_WEAR_PCT = 50;
// The labour of using a blueprint, and of raising an exotic part's tier on top of the Basic price, as a percentage of
// the part's Basic list value.
export const EXOTIC_LABOUR_PCT = 15;

// What a grade multiplies: the price of the part and the attributes it delivers. An exotic part is never bought, so its
// price multiplier is what a tier step of one costs: the Basic price and the labour on it.
export const QUALITY_PRICE_MULT = Object.freeze({ CHEAP: 0.6, BASIC: 1.0, ARTISAN: 2.5, EXOTIC: (100 + EXOTIC_LABOUR_PCT) / 100 });
export const QUALITY_EFFECTIVENESS = Object.freeze({ CHEAP: 0.85, BASIC: 1.0, ARTISAN: 1.18, EXOTIC: (100 + EXOTIC_BONUS_PCT) / 100 });

/** The labour on a part of Basic list value `listValue`, before standing changes it. */
export const exoticLabour = (listValue) => Math.round((listValue * EXOTIC_LABOUR_PCT) / 100);

// The attributes a component's quality scales, `higher is better` ones multiplied by the grade's
// effectiveness. Structural values (tiers, masses, hull_tier, sensor_tier) never change with quality; berths, lander
// seats and mining speed have their own tables below.
export const QUALITY_SCALED_ATTRIBUTES = Object.freeze({
  HULL: ['max_hull_hp'],
  SHIELDS: ['max_shield_hp', 'shield_regen_rate'],
  RADAR: ['radar_range_m', 'identification_range_m'],
  CARGO: ['cargo_capacity_m3'],
  STEALTH: ['stealth_rating'],
  WEAPONS: ['weapon_dps', 'weapon_range_m'],
  ENERGY: ['energy_capacity', 'energy_regen_rate'],
  COMMS: ['comms_range_m'],
  ENGINES: ['max_speed_mps'],
  SENSORS: ['sensor_range_m']
});
// A cooldown multiplier is better when lower, so effectiveness divides it.
export const QUALITY_INVERSE_ATTRIBUTES = Object.freeze({ SENSORS: ['sensor_cooldown_mult'] });
// Ceilings no grade can lift an attribute past: Mach 1 for the drive, and stealth below total invisibility.
export const QUALITY_ATTRIBUTE_CEILINGS = Object.freeze({ max_speed_mps: 343, stealth_rating: 0.95 });

// What a grade changes besides the attributes above: one table per effect, keyed by grade. A new grade is one entry
// in QUALITY_GRADES, in each of the two multipliers above and in each table here.

// Life support berths by tier (index 0 is tier 1): Cheap is 0.85x Basic rounded down, Artisan 1.18x Basic rounded to
// the nearest, so those grades are at least one berth apart at every tier. Exotic is 1.35x Basic rounded down (67 at
// tier 5), except at tier 1, where it has 5 berths to stay above Artisan's 4.
export const QUALITY_BERTHS_BY_TIER = Object.freeze({
  CHEAP: Object.freeze([2, 5, 10, 18, 42]),
  BASIC: LIFE_SUPPORT_BERTHS_BY_TIER,
  ARTISAN: Object.freeze([4, 7, 14, 26, 59]),
  EXOTIC: Object.freeze([5, 8, 16, 29, 67])
});
// Away-team seats by lander tier. CHEAP is for the Cheap landers bought while they were sold.
export const QUALITY_LANDER_SEATS_BY_TIER = Object.freeze({
  CHEAP: Object.freeze([2, 4, 6]),
  BASIC: Object.freeze([2, 4, 6]),
  ARTISAN: Object.freeze([3, 5, 7]),
  EXOTIC: Object.freeze([4, 6, 8])
});
// What the harvester's grade multiplies the ship's extraction_rate_mult by, on top of the captain and crew.
export const QUALITY_MINING_SPEED_MULT = Object.freeze({
  CHEAP: 0.85, BASIC: 1.0, ARTISAN: 1.18, EXOTIC: QUALITY_EFFECTIVENESS.EXOTIC
});
// How long a used hyper jump takes to come back, by engine tier (ShipAttributes `hyper_jump_return_ms`, eotha-contracts
// 1.87.0): 10 hours with an Artisan tier 5 engine, 8 with an exotic one. 0 sets nothing, and the engine's 12 hours stand.
export const ARTISAN_HYPER_JUMP_RETURN_MS = 36_000_000;
export const EXOTIC_HYPER_JUMP_RETURN_MS = 28_800_000;
const NO_RETURN = Object.freeze([0, 0, 0, 0, 0]);
export const QUALITY_HYPER_JUMP_RETURN_MS_BY_TIER = Object.freeze({
  CHEAP: NO_RETURN,
  BASIC: NO_RETURN,
  ARTISAN: Object.freeze([0, 0, 0, 0, ARTISAN_HYPER_JUMP_RETURN_MS]),
  EXOTIC: Object.freeze([0, 0, 0, 0, EXOTIC_HYPER_JUMP_RETURN_MS])
});
// The grades no dock sells any more, by component type. A fitted part of one keeps its values.
export const UNSOLD_QUALITY_GRADES = Object.freeze({ LANDER: Object.freeze(['CHEAP']) });

// The tables above by the attribute each sets: a value per tier that replaces TIER_TABLE's (which is the Basic one),
export const QUALITY_TIER_ATTRIBUTES = Object.freeze({
  LIFE_SUPPORT: Object.freeze({ passenger_capacity: QUALITY_BERTHS_BY_TIER }),
  LANDER: Object.freeze({ lander_capacity: QUALITY_LANDER_SEATS_BY_TIER }),
  ENGINES: Object.freeze({ hyper_jump_return_ms: QUALITY_HYPER_JUMP_RETURN_MS_BY_TIER })
});
// and a multiplier on one no tier sets (BASE_ATTRIBUTES).
export const QUALITY_BASE_ATTRIBUTE_MULTS = Object.freeze({
  HARVESTER: Object.freeze({ extraction_rate_mult: QUALITY_MINING_SPEED_MULT })
});

// --- The 50% health rule --------------------------------------------------------------------------------

// Below this healthPct a component's advanced (tier-driven) mechanics switch off until it is repaired to
// it again; HEALTH_SCALED_ATTRIBUTES (src/config/customs.js) lists what also wears linearly with health.
export const ADVANCED_MECHANICS_MIN_HEALTH_PCT = 50;
export const advancedMechanicsActive = (healthPct) => !Number.isFinite(healthPct) || healthPct >= ADVANCED_MECHANICS_MIN_HEALTH_PCT;

// The reserved outfitting capability bits (contracts 1.8.0) and the component whose damage clears each.
// Crew capability bits are NOT gated by component damage (captain's decision), so only these are. Every
// owner is unassigned (null). This table only CLEARS a bit when its owner is damaged; nothing grants the
// reserved bits yet. Granting them (setting a bit when the owning component's tier or the station's
// capability allows it) belongs to station capability verification (M1-2), which must add that grant
// to computeShipAttributes before an owner assigned here has any effect.
export const OUTFITTING_CAPABILITY_BITS = Object.freeze({
  RESERVED_0x20: 0x20,
  RESERVED_0x100: 0x100,
  RESERVED_0x200: 0x200
});
export const OUTFITTING_CAPABILITY_OWNERS = Object.freeze({
  [OUTFITTING_CAPABILITY_BITS.RESERVED_0x20]: null,
  [OUTFITTING_CAPABILITY_BITS.RESERVED_0x100]: null,
  [OUTFITTING_CAPABILITY_BITS.RESERVED_0x200]: null
});

/** `flags` with every outfitting bit whose owning component (`health[type]`, a healthPct) is below 50% cleared. */
export function gateOutfittingCapabilities(flags, health = {}, owners = OUTFITTING_CAPABILITY_OWNERS) {
  let gated = flags;
  for (const [bit, owner] of Object.entries(owners)) {
    if (owner && !advancedMechanicsActive(health[owner])) gated &= ~Number(bit);
  }
  return gated;
}

// --- Standing -------------------------------------------------------------------------------------------

// A pilot's standing with the faction governing the dock sets its band (score ranges from the faction
// design): at or below HOSTILE_MAX_STANDING the pilot is barred from civilian terminals.
export const HOSTILE_MAX_STANDING = -500;
export const UNFRIENDLY_MAX_STANDING = -150;
export const FRIENDLY_MIN_STANDING = 150;
export const TRUSTED_MIN_STANDING = 450;

// A dock a faction governs makes a sale that leaves a component, the hull included, at this tier (a raise to it or a change
// of grade there) only to a pilot it holds at this standing or better. A dock without a faction (the guild shipyard
// included) asks for none, and an owned component at the tier is kept and repaired without it.
export const STANDING_GATED_TIER = 5;
export const STANDING_GATED_MIN_STANDING = FRIENDLY_MIN_STANDING;
export const FLYING_COLORS_MIN_STANDING = 500;
export const PARAGON_MIN_STANDING = 800;

export const STANDING_BANDS = Object.freeze({
  HOSTILE: 'HOSTILE', // includes Nemesis (-750 and below)
  UNFRIENDLY: 'UNFRIENDLY',
  NEUTRAL: 'NEUTRAL',
  FRIENDLY: 'FRIENDLY',
  TRUSTED: 'TRUSTED',
  FLYING_COLORS: 'FLYING_COLORS',
  PARAGON: 'PARAGON'
});

// The discount D each band contributes to the price (a negative one is a tariff): Unfriendly +30%, Friendly
// -10%, Trusted -15%, Flying Colors -25%, Paragon -35%. A Hostile pilot is barred, not priced.
export const STANDING_DISCOUNT = Object.freeze({
  HOSTILE: 0,
  UNFRIENDLY: -0.3,
  NEUTRAL: 0,
  FRIENDLY: 0.1,
  TRUSTED: 0.15,
  FLYING_COLORS: 0.25,
  PARAGON: 0.35
});

/**
 * The band of a pilot at `standing` with a dock's governing faction. `flyingColors` is true when the pilot
 * flies that faction's colors; with 500+ standing that outranks Trusted, and Paragon outranks it.
 */
export function standingBand(standing, { flyingColors = false } = {}) {
  if (standing <= HOSTILE_MAX_STANDING) return STANDING_BANDS.HOSTILE;
  if (standing <= UNFRIENDLY_MAX_STANDING) return STANDING_BANDS.UNFRIENDLY;
  if (standing >= PARAGON_MIN_STANDING) return STANDING_BANDS.PARAGON;
  if (flyingColors && standing >= FLYING_COLORS_MIN_STANDING) return STANDING_BANDS.FLYING_COLORS;
  if (standing >= TRUSTED_MIN_STANDING) return STANDING_BANDS.TRUSTED;
  if (standing >= FRIENDLY_MIN_STANDING) return STANDING_BANDS.FRIENDLY;
  return STANDING_BANDS.NEUTRAL;
}

// --- Black market ---------------------------------------------------------------------------------------

// A Hostile pilot is refused at civilian terminals, but a low-sec dock refits them on the black market at
// 2.5x to 3.0x the price (fixed per dock, so the quote does not wander between visits).
export const BLACK_MARKET_MIN_MULT = 2.5;
export const BLACK_MARKET_MAX_MULT = 3.0;

/** The black-market multiplier of the dock `stationId`: deterministic, in [2.5, 3.0], to the cent. */
export function blackMarketMultiplier(stationId) {
  const byte = createHash('sha256').update(`outfit_black_market_v1|${stationId}`).digest()[0];
  const span = BLACK_MARKET_MAX_MULT - BLACK_MARKET_MIN_MULT;
  return Math.round((BLACK_MARKET_MIN_MULT + (span * byte) / 255) * 100) / 100;
}

// --- Pricing --------------------------------------------------------------------------------------------

// Labor on replacing a fitted part with a better grade, as a share of the value of the part replaced.
export const REGRADE_SURCHARGE_RATE = 0.15;
// Compounded discounts never cut more than this off, and no quote falls below the floor.
export const MAX_DISCOUNT = 0.7;
export const PRICE_FLOOR_MIN = 25;
export const PRICE_FLOOR_RATE = 0.25;

/**
 * The universal outfitting price (design-dependency-review, conflict 6):
 *
 *   max(floor, round(qualityBase x wealthMult x (1 - min(0.70, discount)) x hostileMult) + surcharge)
 *
 * `qualityBase` is the list price already weighted by quality grade (BasePrice x M_quality; for a part
 * changing grade the value of the new part less the value of the old one). `basePrice` is the unweighted
 * list price the floor is taken from: max(25 cr, 25% of it). `discount` is the sum of every discount
 * (standing, later perks and quirks; a tariff is negative), capped at 70%. `surcharge` is added after the
 * multipliers and is itself subject to the floor, not to the discounts.
 */
export function outfitPrice({ qualityBase, basePrice = qualityBase, wealthMult = 1, discount = 0, hostileMult = 1, surcharge = 0 }) {
  const floor = Math.max(PRICE_FLOOR_MIN, PRICE_FLOOR_RATE * basePrice);
  const priced = Math.round(qualityBase * wealthMult * (1 - Math.min(MAX_DISCOUNT, discount)) * hostileMult) + surcharge;
  return Math.max(Math.round(floor), priced);
}

/** What the labour on a part of Basic list value `listValue` is charged: exoticLabour after the modifiers. */
export const exoticLabourPrice = (listValue, modifiers) => outfitPrice({ ...modifiers, qualityBase: exoticLabour(listValue) });

/**
 * Prices taking a component from `from` ({ tier, quality }) to `to`, where `tierCost(fromTier, toTier)` is
 * the Basic list price of the tiers between. The new part is worth `M_quality(to) x list(0..to.tier)` and the
 * old one `M_quality(from) x list(0..from.tier)` (a tier-1 part is worth its 250 cr, so a tier-1 regrade is
 * priced like any other), and the quote charges the difference: laddering up cheaply and then regrading never
 * undercuts buying the grade outright. A better grade over a fitted part adds the labor surcharge: 15% of the
 * old part's value (a Basic part regraded to Artisan: 15% of its Basic value). A lower grade is never quoted
 * (the caller refuses it), with one exception: `starter`, an essential component's free tier-1 Basic part,
 * moving to a Cheap part is valued as a Cheap part, so the Cheap tier steps cost 0.6x like any other. A `to` of
 * EXOTIC is a tier step of a part that is already exotic (the caller refuses any other): the price of the Basic
 * steps plus the labour they add (exoticLabourPrice at the new tier less that at the old), each after the modifiers.
 * Returns `{ price, listPrice, qualityBase, surcharge }`.
 */
export function quoteOutfit({ from, to, tierCost, starter = false, ...modifiers }) {
  if (normalizeQuality(to.quality) === EXOTIC_QUALITY) {
    const listPrice = tierCost(from.tier, to.tier);
    // The labour is the difference between what using a blueprint costs at the two tiers, each priced and rounded as
    // that charge is, so raising and then using a blueprint on a Basic part comes to the same credits as using it first.
    const labourAt = (tier) => exoticLabourPrice(tierCost(0, tier), modifiers);
    const qualityBase = listPrice + exoticLabour(tierCost(0, to.tier)) - exoticLabour(tierCost(0, from.tier));
    const price = outfitPrice({ qualityBase: listPrice, ...modifiers }) + labourAt(to.tier) - labourAt(from.tier);
    return { price, listPrice, qualityBase, surcharge: 0 };
  }
  const fromMult = QUALITY_PRICE_MULT[normalizeQuality(from.quality)];
  const toMult = QUALITY_PRICE_MULT[normalizeQuality(to.quality)];
  const fromValue = (starter ? Math.min(fromMult, toMult) : fromMult) * tierCost(0, from.tier);
  const toValue = toMult * tierCost(0, to.tier);
  const qualityBase = toValue - fromValue;
  const tierSteps = tierCost(from.tier, to.tier);
  // A pure regrade has no tier steps: its list price is the Basic price of the part itself.
  const listPrice = tierSteps > 0 ? tierSteps : tierCost(0, to.tier);
  const regrade = qualityRank(to.quality) > qualityRank(from.quality);
  const surcharge = regrade ? Math.round(REGRADE_SURCHARGE_RATE * fromValue) : 0;
  return { price: outfitPrice({ qualityBase, basePrice: listPrice, surcharge, ...modifiers }), listPrice, qualityBase, surcharge };
}
