import { COMPONENT_TYPES } from '../config/components.js';
import { QUALITY_GRADES } from '../config/outfitting.js';
import {
  BERTH_UNPAID_CODE, DOCKED_RECEIPT_CODES, STATION_LOCKOUT_CODE, array, berthUnpaidProps, claimKeyUnavailable, enumOf, errorBody,
  insufficientCreditsProps, integer, nullable, object, standardErrors, stationLockoutProps
} from './shared.js';

// Answer schemas of the /ship routes (src/routes/ship/index.js). The loadout is also what other routes answer with.

const SHIP_ATTRIBUTE_NUMBERS = [
  'max_hull_hp', 'dry_mass_kg', 'radar_range_m', 'identification_range_m', 'cargo_capacity_m3', 'stealth_rating',
  'signature_dissipation_rate', 'max_shield_hp', 'shield_regen_rate', 'weapon_dps', 'weapon_range_m', 'weapon_energy_draw',
  'shield_energy_draw', 'energy_capacity',
  'energy_regen_rate', 'comms_range_m', 'max_speed_mps', 'passenger_capacity', 'sensor_range_m', 'sensor_cooldown_mult',
  'lander_capacity', 'docking_time_mult', 'extraction_rate_mult', 'tuning_tolerance_hz', 'ion_fog_shield_resist',
  'node_interference_resist', 'covert_exposure_mult', 'customs_evasion_mult', 'bribe_cost_mult',
  'citadel_inspection_mult'
];
const SHIP_ATTRIBUTE_INTEGERS = [
  'hull_tier', 'cargo_tier', 'shield_tier', 'sensor_tier', 'lander_tier', 'harvester_tier', 'crew_capability_flags', 'harvester_health_pct',
  'crew_aboard', 'passengers_aboard'
];

/** The ship's attributes as src/config/components.js computeShipAttributes derives them (the ShipAttributes of eotha-contracts). */
export const ShipAttributes = {
  $id: 'ShipAttributes',
  type: 'object',
  description: 'What the ship\'s components, captain, crew and passengers add up to. The engine reads the same numbers from the session token.',
  properties: {
    ...Object.fromEntries(SHIP_ATTRIBUTE_NUMBERS.map((name) => [name, { type: 'number' }])),
    ...Object.fromEntries(SHIP_ATTRIBUTE_INTEGERS.map((name) => [name, { type: 'integer' }])),
    hyper_jump_return_ms: { type: 'integer', description: 'How long a used hyper jump takes to come back. Present only with an Artisan or exotic tier 5 engine; absent, the engine\'s 12 hours.' },
    mission_time_mult: { type: 'number', description: 'Multiplies mission time limits. Present only with a captain skill that sets it.' },
    speed_bonus_threshold: { type: 'number', description: 'The speed bonus threshold, as a fraction. Present only with a captain skill that sets it.' },
    inspection_shield_m3: { type: 'number', description: 'Covert cargo, in m3, that a routine customs scan does not find. Present only with a captain skill that sets it.' },
    inspection_shield_passengers: { type: 'integer', description: 'Covert passengers that a routine customs scan does not find. Present only with a captain skill that sets it.' },
    distress_memory: { type: 'boolean', description: 'Distress calls stay listed until they end. Present only with a captain skill that sets it.' }
  },
  required: [...SHIP_ATTRIBUTE_NUMBERS, ...SHIP_ATTRIBUTE_INTEGERS]
};

/** One component of a loadout, with its repair price as POST /ship/repair would charge it now. */
const loadoutComponent = object({
  type: enumOf(COMPONENT_TYPES),
  tier: { type: 'integer', description: '0 for a part the ship does not carry (a lander).' },
  quality: enumOf(QUALITY_GRADES),
  healthPct: integer,
  repairCreditsPerPct: { type: 'number', description: 'Credits per missing health point.' },
  repairCost: { type: 'integer', description: 'Credits to restore the component to 100.' }
}, { required: ['type', 'tier', 'quality', 'healthPct', 'repairCreditsPerPct', 'repairCost'] });

/** GET /ship/loadout, and the start of what the routes that change the ship answer (src/lib/ship.js toLoadout). */
export const ShipLoadout = {
  $id: 'ShipLoadout',
  type: 'object',
  properties: {
    ship_id: { type: 'string', description: 'The id of the active ship.' },
    components: { ...array(loadoutComponent), description: 'Every component type, in COMPONENT_TYPES order.' },
    ship_attributes: { $ref: 'ShipAttributes#' }
  },
  required: ['ship_id', 'components', 'ship_attributes']
};

export const schemas = [ShipAttributes, ShipLoadout];

const loadoutRef = { $ref: 'ShipLoadout#' };
const tokenProperty = { type: 'string', description: 'The session token re-signed with the ship\'s new attributes; use it from now on.' };

// What a route that changes the ship answers: the loadout's own properties, listed again in each answer (allOf is not used in
// answer schemas), followed by what the change adds.
const loadoutFields = {
  ship_id: ShipLoadout.properties.ship_id,
  components: ShipLoadout.properties.components,
  ship_attributes: ShipLoadout.properties.ship_attributes
};
const loadoutRequired = ['ship_id', 'components', 'ship_attributes'];

// The refusals of a docked purchase: the docked receipt and the docked gate (src/lib/docked-receipt.js, docked-gate.js), the dock's
// stock (src/lib/outfitting-station.js) and the rules of the purchase itself. `props` and `codes` are the 403 fields and
// codes only one of the routes answers.
const shipErrors = ({ props = {}, codes = [] } = {}) => ({
  ...standardErrors({ validated: true }),
  403: errorBody({
    ...stationLockoutProps,
    componentType: { type: 'string', description: 'The component type a stock refusal names.' },
    maxTier: { type: 'integer', description: 'The highest tier the dock stocks (a stock refusal).' },
    qualityGrade: { type: 'string', description: 'The quality grade a stock refusal names.' },
    artisanMaxTier: { type: 'integer', description: 'The highest tier the dock stocks in Artisan grade.' },
    ...props
  }, {
    description: 'The docked receipt is missing, not this pilot\'s, stale or from a docking that has ended; the station or the guild has locked the pilot out; the dock does not stock what was asked; or the purchase is not allowed for this pilot.',
    codes: [
      ...DOCKED_RECEIPT_CODES, STATION_LOCKOUT_CODE, 'lander_not_stocked', 'lander_tier_not_stocked', 'lander_quality_not_stocked',
      'component_not_stocked', 'tier_not_stocked', 'quality_not_stocked', 'guest_hull_locked', 'lander_restricted_guest_or_t1',
      'terminal_barred_hostile', ...codes
    ]
  }),
  503: claimKeyUnavailable
});

export const loadoutResponses = {
  200: { ...loadoutRef, description: 'The active ship, created with its default components if the pilot had none.' },
  ...standardErrors({ validated: false })
};

export const devPassengersResponses = {
  200: {
    ...object({ ...loadoutFields, token: tokenProperty }, { required: [...loadoutRequired, 'token'] }),
    description: 'The loadout with the passenger count set, and a token carrying it.'
  },
  ...standardErrors({ validated: true }),
  400: errorBody({ passenger_capacity: { type: 'integer', description: 'Present with code passengers_exceed_capacity.' } }, {
    description: 'The request failed validation, or the passengers and crew would not fit the capacity.',
    codes: ['FST_ERR_VALIDATION', 'passengers_exceed_capacity']
  })
};

export const upgradeResponses = {
  200: {
    ...object({
      ...loadoutFields,
      cost: { type: 'integer', description: 'Credits charged.' },
      credits: { type: 'integer', description: 'The balance after the charge.' },
      qualityGrade: enumOf(QUALITY_GRADES, { description: 'The grade fitted.' }),
      standingBand: nullable({ type: 'string', description: 'The pilot\'s standing band with the governing faction, which set the price; null at an independent dock.' }),
      blackMarket: { type: 'boolean', description: 'True when a Hostile pilot bought at a low-security dock\'s black-market price.' },
      token: tokenProperty
    }, { required: [...loadoutRequired, 'cost', 'credits', 'qualityGrade', 'standingBand', 'blackMarket', 'token'] }),
    description: 'The part is fitted and paid for.'
  },
  ...shipErrors({
    props: {
      componentType: { type: 'string', description: 'The component type a stock or part_standing_too_low refusal names.' },
      factionId: { type: 'string', description: 'The faction governing the dock (hull_standing_too_low, part_standing_too_low).' },
      requiredStanding: { type: 'integer', description: 'The standing that faction asks for (hull_standing_too_low, part_standing_too_low).' },
      standing: { type: 'integer', description: 'The pilot\'s standing with that faction (hull_standing_too_low, part_standing_too_low).' }
    },
    codes: ['hull_standing_too_low', 'part_standing_too_low']
  }),
  400: errorBody({
    maxTier: { type: 'integer', description: 'The ceiling a tier_above_component_max or tier_above_hull_cap refusal names.' },
    hullTier: { type: 'integer', description: 'The hull tier a tier_above_hull_cap refusal is measured against.' },
    currentQualityGrade: { type: 'string', description: 'The grade already fitted (quality_downgrade_refused, exotic_blueprint_required).' }
  }, {
    description: 'The request failed validation, or the refit is not possible: an essential part cannot be removed, the tier is above what the part or the hull allows, the hull budget would be exceeded, a lower grade would replace a better one, an exotic part is asked for without a blueprint, the part is already fitted, or liquids are still aboard.',
    codes: [
      'FST_ERR_VALIDATION', 'tier_above_component_max', 'tier_above_hull_cap', 'refusal_cargo_liquids_aboard', 'quality_downgrade_refused',
      'exotic_blueprint_required'
    ]
  }),
  402: errorBody({ ...insufficientCreditsProps, ...berthUnpaidProps }, {
    description: 'Not enough credits (no code; cost and credits are present), or the guild shipyard\'s berth fee is unpaid (code berth_fee_unpaid; station_id and fee_credits are present).',
    codes: [BERTH_UNPAID_CODE]
  }),
  404: errorBody({}, { description: 'The player row does not exist.' })
};

export const repairResponses = {
  200: {
    ...object({
      ...loadoutFields,
      cost: { type: 'integer', description: 'Credits charged.' },
      credits: { type: 'integer', description: 'The balance after the charge.' },
      repaired: array(object({
        type: enumOf(COMPONENT_TYPES),
        healthBefore: integer,
        cost: { type: 'integer', description: 'Credits charged for this component.' }
      }, { required: ['type', 'healthBefore', 'cost'] }), { description: 'The components restored to 100.' }),
      token: tokenProperty
    }, { required: [...loadoutRequired, 'cost', 'credits', 'repaired', 'token'] }),
    description: 'Every damaged component asked for is restored and paid for.'
  },
  ...shipErrors(),
  402: errorBody({ ...insufficientCreditsProps, ...berthUnpaidProps }, {
    description: 'Not enough credits (no code; cost and credits are present), or the guild shipyard\'s berth fee is unpaid (code berth_fee_unpaid; station_id and fee_credits are present).',
    codes: [BERTH_UNPAID_CODE]
  }),
  404: errorBody({}, { description: 'The player row does not exist.' }),
  409: errorBody({}, { description: 'No component needs repair (code nothing_to_repair).', codes: ['nothing_to_repair'] })
};

