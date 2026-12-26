import { gateForbidden, gatePayment, refused } from './common.js';
import {
  DOCKED_RECEIPT_CODES, array, boolean, claimKeyUnavailable, errorBody, integer, object, standardErrors, string
} from './shared.js';

// Answer schemas of the intel terminal routes (src/routes/game/intel.js; see src/schemas/shared.js for the rules).

const categories = { ...array(string), description: 'IntelCategory names.' };

/** src/lib/intel-voucher.js issueVoucher. */
const voucherProps = {
  issuer_key_id: string,
  pilot_id: string,
  mission_id: string,
  intel_id: string,
  category: { type: 'integer', description: 'The IntelCategory number.' },
  station_entity_id: string,
  system_h3: string,
  issued_at_ms: integer,
  expires_at_ms: integer,
  nonce: string,
  signature: string
};
const voucher = object(voucherProps, {
  required: Object.keys(voucherProps),
  description: 'What the engine redeems for the item\'s detail and classified offer.'
});

/** src/lib/intel.js itemView. */
const itemProps = {
  intel_id: string,
  category: { type: 'string', description: 'The IntelCategory name.' },
  station_entity_id: string,
  system_h3: string,
  hour_epoch: integer,
  slot_index: integer,
  is_free_ambient: boolean,
  base_cost_credits: integer,
  required_standing: integer,
  required_standing_faction_id: string,
  issued_at_ms: integer,
  expires_at_ms: integer,
  signature: string,
  cost_credits: integer,
  budget_cost: integer,
  is_gathered: boolean,
  is_locked: boolean
};

const unlock = object({
  intel_id: string,
  category: integer,
  station_entity_id: string,
  is_accepted: boolean,
  unlock_expires_at_ms: integer,
  voucher: { ...voucher, description: 'Absent when the service has no voucher signing key.' }
}, { required: ['intel_id', 'category', 'station_entity_id', 'is_accepted', 'unlock_expires_at_ms'] });

/** src/lib/sightings.js sightingsForPool. */
const sightingProps = {
  sighting_id: string,
  ship_name: string,
  captain_name: string,
  hull_tier: integer,
  weapon_tier: integer,
  shield_tier: integer,
  flying_colors: string,
  is_stealthed: boolean,
  undocked_at_ms: integer
};

/** How the pilot first learned of a shipyard (LEAD_SOURCES in src/lib/guild-yard-lead.js). */
export const leadSource = { type: 'string', description: 'INTEL, MERCY_PLEA, RESCUE or MERCHANT.' };

const lead = object(
  {
    station_id: string,
    system_h3: string,
    source: leadSource,
    learned_at_ms: integer,
    target_tag: { type: 'string', description: 'The shipyard\'s intel target tag, 16 bytes in base64; absent when none is known.' }
  },
  { required: ['station_id', 'system_h3', 'source', 'learned_at_ms'] }
);

const RECEIPT_CODES = [...DOCKED_RECEIPT_CODES, 'docked_receipt_station_mismatch'];
const accessRefused = { clearance: string, banner: string };

export const schemas = [];

const poolProps = {
  station_entity_id: string,
  hour_epoch: integer,
  clearance: { type: 'string', description: 'The IntelClearance name.' },
  clearance_banner: string,
  surcharge_pct: integer,
  readable_categories: categories,
  free_readable_categories: categories,
  budget_remaining: integer,
  budget_total: integer,
  gathered_intel_ids: array(string),
  unlocks: array(unlock),
  sightings: array(object(sightingProps, { required: Object.keys(sightingProps) })),
  next_refresh_at_ms: integer
};

export const poolResponses = {
  200: object(poolProps, { required: Object.keys(poolProps) }),
  ...standardErrors({ validated: true }),
  402: gatePayment(),
  403: gateForbidden('The docked receipt or the clearance does not open the terminal.', [...RECEIPT_CODES, 'intel_access_refused'],
    accessRefused),
  503: claimKeyUnavailable
};

export const gatherResponses = {
  200: object({
    result: { type: 'string', description: 'GATHER_INTEL_ITEM_RESULT_SUCCESS or GATHER_INTEL_ITEM_RESULT_ALREADY_GATHERED.' },
    item: object(itemProps, { required: Object.keys(itemProps) }),
    voucher,
    credits_charged: integer,
    credits: { type: 'integer', description: 'The balance; absent when the item had been gathered before.' },
    budget_remaining: integer,
    budget_total: integer,
    unlock_expires_at_ms: integer
  }, {
    required: ['result', 'item', 'voucher', 'credits_charged', 'budget_remaining', 'budget_total', 'unlock_expires_at_ms']
  }),
  ...standardErrors({ validated: true }),
  402: gatePayment('The balance does not cover the item (code insufficient_credits). Or:', ['insufficient_credits'],
    { cost_credits: integer, credits: integer }),
  403: gateForbidden('The docked receipt, the clearance, the pilot\'s standing or the item does not allow it.',
    [...RECEIPT_CODES, 'intel_access_refused', 'clearance_too_low', 'intel_item_invalid'],
    { ...accessRefused, required_standing: integer, required_standing_faction_id: string }),
  404: refused('No such intel at this station this hour.', ['unknown_intel_item']),
  409: errorBody({ hour_epoch: integer, cost_credits: integer, budget_remaining: integer, budget_total: integer }, {
    codes: ['intel_pool_expired', 'price_changed', 'budget_exhausted', 'intel_already_unlocked'],
    description: 'The item cannot be gathered as asked.'
  }),
  503: refused(
    'The service cannot verify engine claims (error CLAIM_KEY_NOT_CONFIGURED) or cannot sign vouchers (code intel_voucher_key_not_configured).'
  )
};

export const guildYardLeadResponses = {
  200: object({ lead, is_new: boolean }, { required: ['lead', 'is_new'] }),
  ...standardErrors({ validated: true }),
  400: refused('The request failed validation, or does not hold a lead.', ['FST_ERR_VALIDATION', 'guild_yard_lead_malformed']),
  403: refused('The lead is badly signed or not valid for this pilot (problem says why).', ['guild_yard_lead_invalid'],
    { problem: string }),
  503: claimKeyUnavailable
};

export const guildYardsResponses = {
  200: object({ guild_yards: array(lead, { description: 'The earliest learned first.' }) }, { required: ['guild_yards'] }),
  ...standardErrors()
};
