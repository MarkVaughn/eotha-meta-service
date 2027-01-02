// The response schema of GET /game/catalog (src/lib/catalog.js builds the body). Every field is described: Fastify serializes
// the answer through it, so a table the schema leaves out would be dropped from the response, and tests/catalog.test.js
// compares the response with the config to catch one.
import { SECURITY, standardErrors } from '../../schemas/shared.js';

const str = { type: 'string' };
const int = { type: 'integer' };
const num = { type: 'number' };
const bool = { type: 'boolean' };
const strings = { type: 'array', items: str };
const ints = { type: 'array', items: int };
const nums = { type: 'array', items: num };
const nullableInt = { type: ['integer', 'null'] };
const array = (items) => ({ type: 'array', items });
// An object whose `properties` are all always present, but those named in `optional`.
const object = (properties, optional = []) => ({
  type: 'object',
  properties,
  required: Object.keys(properties).filter((key) => !optional.includes(key)),
  additionalProperties: false
});
// An object keyed by id or by name.
const mapOf = (items) => ({ type: 'object', additionalProperties: items });

// `{ mult }` multiplies a ship attribute, `{ add }` adds to it and `{ set }` turns a flag on.
const shipEffects = mapOf(object({ mult: num, add: num, set: bool }, ['mult', 'add', 'set']));
const crewTerms = object({ crewSlots: int, wageMult: num, signingMult: num, startMorale: num, moraleDecayMult: num },
  ['crewSlots', 'wageMult', 'signingMult', 'startMorale', 'moraleDecayMult']);

const shipTables = object({
  componentTypes: strings,
  essentialComponents: strings,
  optionalComponents: strings,
  absentByDefault: strings,
  minTier: int,
  maxTier: int,
  maxTierByType: mapOf(int),
  defaultTiers: mapOf(int),
  hullTierComponentHeadroom: int,
  hullBudgets: ints,
  hullStandingRequirement: object({ hullTier: int, minStanding: int }),
  partStandingRequirement: object({ tier: int, minStanding: int }),
  tierUpgradeCost: mapOf(int),
  landerTierUpgradeCost: mapOf(int),
  quality: object({
    grades: strings,
    defaultQuality: str,
    priceMult: mapOf(num),
    effectiveness: mapOf(num),
    scaledAttributes: mapOf(strings),
    inverseAttributes: mapOf(strings),
    attributeCeilings: mapOf(num),
    tierAttributes: mapOf(mapOf(mapOf(nums))),
    baseAttributeMults: mapOf(mapOf(mapOf(num))),
    unsoldGrades: mapOf(strings)
  }),
  pricing: object({
    regradeSurchargeRate: num,
    maxDiscount: num,
    priceFloorMin: num,
    priceFloorRate: num,
    blackMarketMinMult: num,
    blackMarketMaxMult: num
  }),
  repair: object({
    creditsPerPct: num,
    listPriceShare: num,
    minComponentHealthPct: num,
    advancedMechanicsMinHealthPct: num,
    healthScaledAttributes: mapOf(strings)
  }),
  tierTable: mapOf(mapOf(nums)),
  zeroTierOverrides: mapOf(num),
  baseAttributes: mapOf(num),
  effectAttributeCeilings: mapOf(num),
  effectAttributeFloors: mapOf(num)
});

const captainTables = object({
  maxLevel: int,
  levelXp: ints,
  branches: strings,
  tier2BranchPrereq: int,
  tier3BranchPrereq: int,
  megastructureArrivalXp: int,
  traits: array(object({
    id: str, name: str, branch: str, tier: int, summary: str, ship: shipEffects, hullBudgetBonus: num, crew: crewTerms
  })),
  legacyDoctrines: array(object({ id: str, name: str, tier: int, summary: str, ship: shipEffects, crew: crewTerms, xpMult: num })),
  retirement: object({ honorsRetireMinLevel: int, earlyDischargeFeeCredits: int, maxActiveLegacyDoctrines: int, promoteCrewMinMorale: num })
});

// The effect fields of a crew quirk (src/config/crew.js QUIRKS): a quirk sets only some of them.
const quirkEffects = {
  wageBp: num,
  signingMult: num,
  startMorale: num,
  stat: array(object({ delta: num, rank: str, minMorale: num }, ['rank', 'minMorale'])),
  zeroWhenDisgruntled: bool,
  inspiredAt: num,
  moraleShift: num,
  xpMult: num,
  feeMult: num,
  idleGrace: num,
  idleDecay: num,
  shoreLeaveDelta: num,
  enduranceMult: num,
  outpostGain: num,
  luck: num,
  homeMoraleGain: num,
  homeXpMult: num,
  homeReputationBonus: num,
  betrayalPenalty: num,
  abandonPenalty: num,
  homeAbandonPenalty: num,
  covertAcceptPenalty: num,
  homeStationGain: num,
  homeOutpostGain: num,
  homeRestedCap: num,
  awayStationGain: num,
  awayOutpostGain: num,
  awayFatigueMult: num,
  missionPayoutMult: num,
  vipPassagePayoutMult: num,
  covertGammaPayoutMult: num,
  overtReputationBonus: num,
  covertExposureMult: num,
  citadelInspectionMult: num,
  inspiredTuningToleranceHz: num
};

const crewTables = object({
  ranks: strings,
  wageShareBp: mapOf(int),
  signingBonusCredits: mapOf(int),
  minWageBp: int,
  maxTotalWageBp: int,
  repReqScore: mapOf(int),
  independentStationRepReqScore: mapOf(int),
  maxCrewByHullTier: ints,
  maxActiveCrewPerClass: int,
  maxStandbyCrew: int,
  standbyTransferFeeCredits: int,
  lifeSupportBerthsByTier: ints,
  training: object({ xpReq: mapOf(int), feeCredits: mapOf(int) }),
  morale: object({
    initial: num,
    max: num,
    inspiredThreshold: num,
    nominalThreshold: num,
    disgruntledThreshold: num,
    multipliers: mapOf(num),
    bands: strings,
    shorePay: object({ credits: mapOf(int), gain: int, cap: int, wealths: strings })
  }),
  capabilityBits: mapOf(int),
  perks: mapOf(str),
  classes: array(object({
    id: str,
    name: str,
    // One value per rank: `pct` is a fractional change to the attribute and `add` an addition.
    effects: array(object({ attr: str, pct: nums, add: nums }, ['pct', 'add'])),
    juryRigSlots: ints,
    // The bit the class signs into the ship's crew capability flags, from the rank `rank` up.
    capabilities: array(object({ bit: int, rank: str })),
    resists: mapOf(nums),
    perks: mapOf(nums)
  })),
  quirks: array(object({
    id: str, key: str, name: str, category: str, weight: int, summary: str, ...quirkEffects
  }, Object.keys(quirkEffects))),
  motivations: strings,
  pilotQuirks: array(object({
    id: str,
    motivation: str,
    name: str,
    ship: shipEffects,
    crew: crewTerms,
    terms: mapOf(num),
    xpMult: num,
    inspectShield: num
  }, ['ship', 'crew', 'terms', 'xpMult', 'inspectShield']))
});

const combatTables = object({
  // The simulated time of one combat beat, in seconds.
  beatSeconds: int,
  orders: array(object({
    // The eotha.rtse.v1.CombatOrderId number.
    orderId: int,
    crewClass: str,
    // Keyed by rank.
    energyCost: mapOf(int),
    cooldownBeats: int
  }))
});

const factionTables = object({
  ids: strings,
  rivals: array(strings),
  minStanding: int,
  maxStanding: int,
  rivalCapThreshold: int,
  rivalCap: int,
  paragonThreshold: int,
  nonParagonCapWhenParagonActive: int,
  flyingColorsMinRep: int,
  flyingColorsRepGrowthMult: num,
  spawnControlledStanding: int,
  spawnNeighborStanding: int,
  hostileStandingMax: int,
  // `min` is null for the tier with no lower bound.
  standingTiers: array(object({ id: str, min: nullableInt })),
  outfittingBands: object({
    ids: strings,
    hostileMaxStanding: int,
    unfriendlyMaxStanding: int,
    friendlyMinStanding: int,
    trustedMinStanding: int,
    flyingColorsMinStanding: int,
    paragonMinStanding: int,
    discount: mapOf(num)
  }),
  // A cost is null for a tier the faction sells no permit to.
  miningPermit: object({ ttlMs: int, costs: mapOf(nullableInt) }),
  exportTollBp: mapOf(int)
});

const portraitTables = object({ options: mapOf(strings) });

export const catalogSchema = {
  tags: ['catalog'],
  summary: 'The game tables a client copies',
  description: 'The ship, captain, crew, combat, faction and portrait tables the service enforces, with a content hash. The answer carries the hash as its entity tag: send it back as `If-None-Match` and an unchanged catalog is answered 304 with no body.',
  security: SECURITY,
  response: {
    ...standardErrors(),
    200: object({
      schemaVersion: int,
      // SHA-256 of the canonical JSON of everything below it (keys sorted, no whitespace), as lowercase hex; the entity tag is this in quotes.
      hash: str,
      ship: shipTables,
      captain: captainTables,
      crew: crewTables,
      combat: combatTables,
      factions: factionTables,
      portrait: portraitTables
    }),
    304: { type: 'null', description: 'The catalog still has the hash sent as `If-None-Match`. No body.' }
  }
};
