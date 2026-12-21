import {
  CARGO_CODES, crewEffects, dockedCrewFields, gateForbidden, gatePayment, lots, payoutFields, refused, tokenProperty
} from './common.js';
import {
  DOCKED_RECEIPT_CODES, boolean, claimKeyUnavailable, integer, object, standardErrors, string
} from './shared.js';

// Answer schemas of the cargo routes (src/routes/game/cargo.js; see src/schemas/shared.js for the rules).

const hold = { $ref: 'CargoHold#' };
const applied = { type: 'boolean', description: 'False for a stale snapshot, which changes nothing.' };

export const schemas = [];

export const holdResponses = {
  200: hold,
  ...standardErrors()
};

export const leaseResponses = {
  200: object({ token: tokenProperty, cargo: hold }, { required: ['token', 'cargo'] }),
  ...standardErrors()
};

export const manifestResponses = {
  200: object({ applied }, { required: ['applied'] }),
  ...standardErrors({ validated: true }),
  403: refused('The manifest is another pilot\'s or badly signed.', ['cargo_manifest_invalid']),
  409: refused('The cargo record is fenced out.', [...CARGO_CODES]),
  503: claimKeyUnavailable
};

export const sellResponses = {
  200: object({
    credits: { type: 'integer', description: 'The balance after the sale.' },
    total_credits: { type: 'integer', description: 'The same as grossCredits.' },
    ...payoutFields,
    oreSaleBonusCredits: integer,
    amnestyCredits: { type: 'integer', description: 'Present when poached ore was charged for.' },
    domesticReputation: integer,
    crew_morale: crewEffects,
    docking: dockedCrewFields.docking,
    lots,
    replayed: { type: 'boolean', description: 'True for a sale credited before: it lists no crew payouts.' },
    token: tokenProperty
  }, {
    required: ['credits', 'total_credits', 'grossCredits', 'crewShareCredits', 'netCredits', 'lots', 'replayed']
  }),
  ...standardErrors({ validated: true }),
  403: gateForbidden('The sale record, or the docked receipt sent or needed, does not allow the sale.',
    [...DOCKED_RECEIPT_CODES, 'docked_receipt_wrong_station', 'sale_record_invalid']),
  409: refused('The sale cannot be credited.', ['sale_nonce_conflict', ...CARGO_CODES, 'credit_overflow']),
  503: claimKeyUnavailable
};

const boughtLot = object({
  resource_type: string,
  units_milli: integer,
  grade: integer,
  purity_bp: integer,
  origin_system_h3: string,
  origin_faction_id: string,
  customs_status: string,
  cost_credits: integer
}, { required: ['resource_type', 'units_milli', 'grade', 'purity_bp', 'cost_credits'] });

export const buyResponses = {
  200: object({ purchase: boughtLot, credits: integer, cargo: hold, token: tokenProperty },
    { required: ['purchase', 'credits', 'cargo', 'token'] }),
  ...standardErrors({ validated: true }),
  402: gatePayment('The balance does not cover the ore (code ore_unaffordable). Or:', ['ore_unaffordable'],
    { cost_credits: integer, credits: integer }),
  403: gateForbidden('The docked receipt does not allow the purchase.', [...DOCKED_RECEIPT_CODES]),
  409: refused('The dock does not sell that, or the hold has no room.', ['ore_offer_not_found', 'ore_offer_exceeded', 'cargo_hold_full'],
    { max_units_milli: integer }),
  503: claimKeyUnavailable
};

export const clearExportResponses = {
  200: object({
    success: boolean,
    system_h3: string,
    faction_id: string,
    cleared_lots: integer,
    value_credits: integer,
    toll_bp: integer,
    toll_credits: integer,
    credits: integer,
    cargo: hold,
    token: tokenProperty
  }, {
    required: ['success', 'system_h3', 'faction_id', 'cleared_lots', 'value_credits', 'toll_bp', 'toll_credits', 'credits', 'cargo', 'token']
  }),
  ...standardErrors({ validated: true }),
  402: gatePayment('The balance does not cover the export toll (code toll_unaffordable). Or:', ['toll_unaffordable'],
    { toll_credits: integer, credits: integer }),
  403: gateForbidden('The docked receipt does not allow the clearance.', [...DOCKED_RECEIPT_CODES]),
  409: refused('There is nothing to clear here.', ['export_not_regulated', 'nothing_to_clear']),
  503: claimKeyUnavailable
};
