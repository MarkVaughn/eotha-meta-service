// The game catalog: the tables a client would otherwise copy out of src/config (ship and part prices and the inputs of
// the derived ship statistics, the captain trait catalog, the crew classes and quirks with their effects, the combat
// crew orders, the faction standing bands and the portrait vocabulary), served by GET /game/catalog. This module only
// reads the config modules and never states a value of its own: a value changes in src/config and the catalog follows. The route is
// src/routes/game/catalog.js and its response schema src/routes/game/catalog-schema.js.
import { createHash } from 'node:crypto';
import {
  ATTRIBUTE_CEILINGS, ATTRIBUTE_FLOORS, BRANCHES, EARLY_DISCHARGE_FEE_CREDITS, HONORS_RETIRE_MIN_LEVEL, LEGACY_DOCTRINES,
  LEVEL_XP, MAX_ACTIVE_LEGACY_DOCTRINES, MAX_CAPTAIN_LEVEL, PROMOTE_CREW_MIN_MORALE, TIER_2_BRANCH_PREREQ, TIER_3_BRANCH_PREREQ, TRAITS
} from '../config/captain.js';
import { CLASS_ORDERS, COMBAT_BEAT_SECONDS, COMBAT_ORDERS, orderEnergyCost } from '../config/combat.js';
import {
  ABSENT_BY_DEFAULT, BASE_ATTRIBUTES, COMPONENT_TYPES, ESSENTIAL_COMPONENTS, HULL_BUDGETS, HULL_TIER_COMPONENT_HEADROOM,
  LANDER_TIER_UPGRADE_COST, MAX_TIER, MIN_TIER, OPTIONAL_COMPONENTS, TIER_TABLE, TIER_UPGRADE_COST, ZERO_TIER_OVERRIDES,
  defaultComponents, maxTierOf
} from '../config/components.js';
import { HEALTH_SCALED_ATTRIBUTES, MIN_COMPONENT_HEALTH_PCT, REPAIR_CREDITS_PER_PCT, REPAIR_LIST_PRICE_SHARE } from '../config/customs.js';
import {
  CREW_CAPABILITY, CREW_CLASS_IDS, CREW_CLASSES, CREW_PERK, CREW_REP_REQ_SCORE, CREW_SIGNING_BONUS_CREDITS, CREW_TRAINING_FEE_CREDITS,
  CREW_TRAINING_XP_REQ, CREW_WAGE_SHARE_BP, DISGRUNTLED_MORALE_THRESHOLD, INDEPENDENT_STATION_REP_REQ_SCORE, INITIAL_CREW_MORALE,
  INSPIRED_MORALE_THRESHOLD, LIFE_SUPPORT_BERTHS_BY_TIER, MAX_ACTIVE_CREW_PER_CLASS,
  MAX_CREW_BY_HULL_TIER, MAX_CREW_MORALE, MAX_STANDBY_CREW, MAX_TOTAL_WAGE_BP, MIN_CREW_WAGE_BP, MORALE_MULT, NOMINAL_MORALE_THRESHOLD,
  QUIRKS, RANKS, SHORE_PAY_CREDITS, SHORE_PAY_MORALE_CAP, SHORE_PAY_MORALE_GAIN, SHORE_PAY_WEALTHS, STANDBY_TRANSFER_FEE_CREDITS
} from '../config/crew.js';
import { MORALE_BANDS } from '../config/crew-morale.js';
import {
  FACTION_IDS, FLYING_COLORS_MIN_REP, FLYING_COLORS_REP_GROWTH_MULT, MAX_STANDING, MIN_STANDING, NON_PARAGON_CAP_WHEN_PARAGON_ACTIVE,
  PARAGON_THRESHOLD, RIVALS, RIVAL_CAP, RIVAL_CAP_THRESHOLD, SPAWN_CONTROLLED_STANDING, SPAWN_NEIGHBOR_STANDING
} from '../config/factions.js';
import {
  ADVANCED_MECHANICS_MIN_HEALTH_PCT, BLACK_MARKET_MAX_MULT, BLACK_MARKET_MIN_MULT, DEFAULT_QUALITY, FLYING_COLORS_MIN_STANDING,
  FRIENDLY_MIN_STANDING, HOSTILE_MAX_STANDING, MAX_DISCOUNT, PARAGON_MIN_STANDING, PRICE_FLOOR_MIN, PRICE_FLOOR_RATE,
  QUALITY_ATTRIBUTE_CEILINGS, QUALITY_BASE_ATTRIBUTE_MULTS, QUALITY_EFFECTIVENESS, QUALITY_GRADES, QUALITY_INVERSE_ATTRIBUTES,
  QUALITY_PRICE_MULT, QUALITY_SCALED_ATTRIBUTES, QUALITY_TIER_ATTRIBUTES, REGRADE_SURCHARGE_RATE, STANDING_BANDS,
  STANDING_DISCOUNT, STANDING_GATED_MIN_STANDING, STANDING_GATED_TIER, TRUSTED_MIN_STANDING, UNFRIENDLY_MAX_STANDING,
  UNSOLD_QUALITY_GRADES,
  EXOTIC_QUALITY
} from '../config/outfitting.js';
import { PORTRAIT_OPTIONS } from '../config/pilot.js';
import { MOTIVATIONS, PILOT_QUIRKS } from '../config/pilot-quirks.js';
import { EXPORT_TOLL_BP, HOSTILE_STANDING_MAX, MINING_PERMIT_COSTS, MINING_PERMIT_TTL_MS, STANDING_TIERS } from '../config/regulation.js';

// Bumped when the shape of the catalog changes, not when a value in it does (the hash follows the values).
export const CATALOG_SCHEMA_VERSION = 5;

// The grades no dock sells, by component type: those of UNSOLD_QUALITY_GRADES, and EXOTIC, which only a blueprint gives.
const UNSOLD_GRADES = Object.fromEntries(COMPONENT_TYPES.map((type) => [type, [...(UNSOLD_QUALITY_GRADES[type] ?? []), EXOTIC_QUALITY]]));

// Ship and part prices, and what the derived ship statistics are computed from (computeShipAttributes in
// src/config/components.js): the attribute each tier of each component sets, the attributes no component sets, the
// grade multipliers and tables and the limits the traits and crew are held to.
function shipTables() {
  return {
    componentTypes: COMPONENT_TYPES,
    essentialComponents: ESSENTIAL_COMPONENTS,
    optionalComponents: OPTIONAL_COMPONENTS,
    absentByDefault: ABSENT_BY_DEFAULT,
    minTier: MIN_TIER,
    maxTier: MAX_TIER,
    maxTierByType: Object.fromEntries(COMPONENT_TYPES.map((type) => [type, maxTierOf(type)])),
    defaultTiers: Object.fromEntries(defaultComponents().map(({ type, tier }) => [type, tier])),
    hullTierComponentHeadroom: HULL_TIER_COMPONENT_HEADROOM,
    // The subsystem points a hull of each tier carries (index 0 is tier 1), before the captain's traits.
    hullBudgets: HULL_BUDGETS,
    // A dock a faction governs sells any component, the hull included, at `tier` (a raise or a change of grade) only to a
    // pilot with `minStanding` or better with it. `hullStandingRequirement` states the hull's share of that rule, which released clients read.
    hullStandingRequirement: { hullTier: STANDING_GATED_TIER, minStanding: STANDING_GATED_MIN_STANDING },
    partStandingRequirement: { tier: STANDING_GATED_TIER, minStanding: STANDING_GATED_MIN_STANDING },
    // Credits to reach a tier from the one below it, keyed by the tier reached; the lander has its own table.
    tierUpgradeCost: TIER_UPGRADE_COST,
    landerTierUpgradeCost: LANDER_TIER_UPGRADE_COST,
    quality: {
      grades: QUALITY_GRADES,
      defaultQuality: DEFAULT_QUALITY,
      priceMult: QUALITY_PRICE_MULT,
      effectiveness: QUALITY_EFFECTIVENESS,
      scaledAttributes: QUALITY_SCALED_ATTRIBUTES,
      inverseAttributes: QUALITY_INVERSE_ATTRIBUTES,
      attributeCeilings: QUALITY_ATTRIBUTE_CEILINGS,
      // By component type, attribute and grade: the values by tier that replace tierTable's (which are the Basic ones),
      // and the multipliers on baseAttributes.
      tierAttributes: QUALITY_TIER_ATTRIBUTES,
      baseAttributeMults: QUALITY_BASE_ATTRIBUTE_MULTS,
      // The grades no dock sells, by component type.
      unsoldGrades: UNSOLD_GRADES
    },
    pricing: {
      regradeSurchargeRate: REGRADE_SURCHARGE_RATE,
      maxDiscount: MAX_DISCOUNT,
      priceFloorMin: PRICE_FLOOR_MIN,
      priceFloorRate: PRICE_FLOOR_RATE,
      blackMarketMinMult: BLACK_MARKET_MIN_MULT,
      blackMarketMaxMult: BLACK_MARKET_MAX_MULT
    },
    repair: {
      creditsPerPct: REPAIR_CREDITS_PER_PCT,
      listPriceShare: REPAIR_LIST_PRICE_SHARE,
      minComponentHealthPct: MIN_COMPONENT_HEALTH_PCT,
      advancedMechanicsMinHealthPct: ADVANCED_MECHANICS_MIN_HEALTH_PCT,
      healthScaledAttributes: HEALTH_SCALED_ATTRIBUTES
    },
    // Attribute values by component type and tier (index 0 is tier 1).
    tierTable: TIER_TABLE,
    zeroTierOverrides: ZERO_TIER_OVERRIDES,
    baseAttributes: BASE_ATTRIBUTES,
    // The limits the captain traits and the crew cannot move an attribute past.
    effectAttributeCeilings: ATTRIBUTE_CEILINGS,
    effectAttributeFloors: ATTRIBUTE_FLOORS
  };
}

// The captain's leveling curve, the trait catalog and the Legacy Doctrines. `ship` effects are `{ mult }`, `{ add }` or `{ set }`
// per ship attribute; `crew` holds the crew terms a trait sets.
function captainTables() {
  return {
    maxLevel: MAX_CAPTAIN_LEVEL,
    // The cumulative XP to reach each level (index 0 is level 1).
    levelXp: LEVEL_XP,
    branches: BRANCHES,
    tier2BranchPrereq: TIER_2_BRANCH_PREREQ,
    tier3BranchPrereq: TIER_3_BRANCH_PREREQ,
    traits: Object.values(TRAITS),
    legacyDoctrines: Object.values(LEGACY_DOCTRINES),
    retirement: {
      honorsRetireMinLevel: HONORS_RETIRE_MIN_LEVEL,
      earlyDischargeFeeCredits: EARLY_DISCHARGE_FEE_CREDITS,
      maxActiveLegacyDoctrines: MAX_ACTIVE_LEGACY_DOCTRINES,
      promoteCrewMinMorale: PROMOTE_CREW_MIN_MORALE
    }
  };
}

// Crew classes and quirks with their effects, the wage and signing terms and the morale bands. A class's `effects` and
// `resists` and `perks` hold one value per rank (index 0 is the first of `ranks`).
function crewTables() {
  return {
    ranks: RANKS,
    wageShareBp: CREW_WAGE_SHARE_BP,
    signingBonusCredits: CREW_SIGNING_BONUS_CREDITS,
    minWageBp: MIN_CREW_WAGE_BP,
    maxTotalWageBp: MAX_TOTAL_WAGE_BP,
    repReqScore: CREW_REP_REQ_SCORE,
    independentStationRepReqScore: INDEPENDENT_STATION_REP_REQ_SCORE,
    maxCrewByHullTier: MAX_CREW_BY_HULL_TIER,
    maxActiveCrewPerClass: MAX_ACTIVE_CREW_PER_CLASS,
    maxStandbyCrew: MAX_STANDBY_CREW,
    standbyTransferFeeCredits: STANDBY_TRANSFER_FEE_CREDITS,
    lifeSupportBerthsByTier: LIFE_SUPPORT_BERTHS_BY_TIER,
    training: { xpReq: CREW_TRAINING_XP_REQ, feeCredits: CREW_TRAINING_FEE_CREDITS },
    morale: {
      initial: INITIAL_CREW_MORALE,
      max: MAX_CREW_MORALE,
      inspiredThreshold: INSPIRED_MORALE_THRESHOLD,
      nominalThreshold: NOMINAL_MORALE_THRESHOLD,
      disgruntledThreshold: DISGRUNTLED_MORALE_THRESHOLD,
      multipliers: MORALE_MULT,
      bands: Object.values(MORALE_BANDS),
      // POST /game/crew/shore-pay: `credits` by rank for each member who gains `gain` morale, up to `cap`,
      // sold at docks of these `wealths`.
      shorePay: {
        credits: SHORE_PAY_CREDITS,
        gain: SHORE_PAY_MORALE_GAIN,
        cap: SHORE_PAY_MORALE_CAP,
        wealths: SHORE_PAY_WEALTHS
      }
    },
    capabilityBits: CREW_CAPABILITY,
    perks: CREW_PERK,
    classes: CREW_CLASS_IDS.map((id) => {
      const { name, effects, juryRigSlots, capabilities, resists, perks } = CREW_CLASSES[id];
      return { id, name, effects, juryRigSlots, capabilities: capabilities.map(([bit, rank]) => ({ bit, rank })), resists, perks };
    }),
    quirks: Object.values(QUIRKS),
    motivations: MOTIVATIONS,
    pilotQuirks: Object.entries(PILOT_QUIRKS).map(([id, quirk]) => ({ id, ...quirk }))
  };
}

// Faction standing: the caps, the seven standing tiers and the outfitting bands with the discount each carries, and what
// a mining permit and the export toll cost by tier. A tier with no lower bound (`min` null) is the worst one.
function factionTables() {
  return {
    ids: FACTION_IDS,
    rivals: RIVALS,
    minStanding: MIN_STANDING,
    maxStanding: MAX_STANDING,
    rivalCapThreshold: RIVAL_CAP_THRESHOLD,
    rivalCap: RIVAL_CAP,
    paragonThreshold: PARAGON_THRESHOLD,
    nonParagonCapWhenParagonActive: NON_PARAGON_CAP_WHEN_PARAGON_ACTIVE,
    flyingColorsMinRep: FLYING_COLORS_MIN_REP,
    flyingColorsRepGrowthMult: FLYING_COLORS_REP_GROWTH_MULT,
    spawnControlledStanding: SPAWN_CONTROLLED_STANDING,
    spawnNeighborStanding: SPAWN_NEIGHBOR_STANDING,
    hostileStandingMax: HOSTILE_STANDING_MAX,
    // Best first, each from its `min` standing up.
    standingTiers: STANDING_TIERS.map(({ id, min }) => ({ id, min: Number.isFinite(min) ? min : null })),
    outfittingBands: {
      ids: Object.values(STANDING_BANDS),
      hostileMaxStanding: HOSTILE_MAX_STANDING,
      unfriendlyMaxStanding: UNFRIENDLY_MAX_STANDING,
      friendlyMinStanding: FRIENDLY_MIN_STANDING,
      trustedMinStanding: TRUSTED_MIN_STANDING,
      flyingColorsMinStanding: FLYING_COLORS_MIN_STANDING,
      paragonMinStanding: PARAGON_MIN_STANDING,
      discount: STANDING_DISCOUNT
    },
    miningPermit: { ttlMs: MINING_PERMIT_TTL_MS, costs: MINING_PERMIT_COSTS },
    exportTollBp: EXPORT_TOLL_BP
  };
}

// The length of a combat beat, and the combat crew orders, one entry per class and order it grants, with what the order
// costs by the rank of the member who gives it (before captain traits) and its cooldown: the values the session token's
// combat claim is signed from.
function combatTables() {
  return {
    beatSeconds: COMBAT_BEAT_SECONDS,
    orders: Object.entries(CLASS_ORDERS).flatMap(([crewClass, orderIds]) => orderIds.map((orderId) => ({
      orderId,
      crewClass,
      energyCost: Object.fromEntries(RANKS.map((rank) => [rank, orderEnergyCost(orderId, rank)])),
      cooldownBeats: COMBAT_ORDERS[orderId].cooldownBeats
    })))
  };
}

/** The tables of the catalog, as the plain JSON the route answers with (no hash yet). */
export function catalogContent() {
  const content = {
    schemaVersion: CATALOG_SCHEMA_VERSION,
    ship: shipTables(),
    captain: captainTables(),
    crew: crewTables(),
    combat: combatTables(),
    factions: factionTables(),
    portrait: { options: PORTRAIT_OPTIONS }
  };
  // A round trip through JSON takes a copy no later change to a config object can reach, and leaves exactly what the wire carries.
  return JSON.parse(JSON.stringify(content));
}

/** `value` as JSON with every object's keys sorted and no whitespace: the same value always gives the same text. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The content hash of a catalog: SHA-256, in lowercase hex, of the canonical JSON of the catalog without its `hash`. */
export function catalogHash(content) {
  const { hash, ...rest } = content;
  return createHash('sha256').update(canonicalJson(rest)).digest('hex');
}

/** The whole catalog the route answers with: the tables and their content hash. */
export function buildCatalog() {
  const content = catalogContent();
  return { hash: catalogHash(content), ...content };
}

// The config is fixed for the life of the process, so the catalog is built once.
export const CATALOG = Object.freeze(buildCatalog());

/** The entity tag of the catalog with `hash`. */
export const catalogEtag = (hash) => `"${hash}"`;

/**
 * Whether an `If-None-Match` header names the catalog with `hash` (weak comparison, as RFC 9110 has a GET use): any listed
 * tag that is its entity tag with or without a `W/` prefix, or `*`.
 */
export function etagMatches(header, hash) {
  if (typeof header !== 'string') return false;
  return header.split(',').map((tag) => tag.trim()).some((tag) => tag === '*' || tag.replace(/^W\//, '') === catalogEtag(hash));
}
