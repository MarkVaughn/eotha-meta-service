import { EXOTIC_RESULT } from '../config/exotic.js';
import { tokenProperty } from './common.js';
import {
  BERTH_UNPAID_CODE, DOCKED_RECEIPT_CODES, STATION_LOCKOUT_CODE, array, berthUnpaidProps, claimKeyUnavailable, enumOf, errorBody,
  integer, object, standardErrors, stationLockoutProps, string
} from './shared.js';

// Answer schemas of the exotic routes (src/routes/game/exotic.js; see src/schemas/shared.js for the rules).

const result = enumOf(Object.values(EXOTIC_RESULT));
const attributes = { $ref: 'ShipAttributes#' };

/** eotha-contracts `ExoticBlueprints` (src/lib/exotic.js blueprintsView). */
const blueprints = object({
  held: { type: 'integer', description: 'Unused blueprints.' },
  bonus_pct: { type: 'integer', description: 'What an exotic part adds to what its grade scales.' },
  wear_pct: { type: 'integer', description: 'The share of a fight\'s wear an exotic part takes.' },
  labour_pct: { type: 'integer', description: 'Labour, as a share of the part\'s BASIC list value.' }
}, { required: ['held', 'bonus_pct', 'wear_pct', 'labour_pct'] });

const quote = object({
  component_type: string,
  tier: integer,
  quality: { type: 'string', description: 'The QualityGrade fitted now.' },
  result,
  labour_credits: { type: 'integer', description: 'After standing changes; 0 when the dock cannot do the work.' },
  attributes_after: { ...attributes, description: 'The ship\'s attributes with this component exotic; absent on NO_EFFECT.' }
}, { required: ['component_type', 'tier', 'quality', 'result', 'labour_credits'] });

// The refusals of a docked service: the receipt, the docked gate and the claim key.
const dockedErrors = {
  ...standardErrors({ validated: true }),
  402: errorBody({ ...berthUnpaidProps }, { description: 'The guild shipyard\'s berth fee or the casino\'s docking fee is unpaid.', codes: [BERTH_UNPAID_CODE] }),
  403: errorBody({ ...stationLockoutProps }, {
    description: 'The docked receipt is missing, not this pilot\'s, stale or from a docking that has ended, or the station or the guild has locked the pilot out.',
    codes: [...DOCKED_RECEIPT_CODES, STATION_LOCKOUT_CODE]
  }),
  503: claimKeyUnavailable
};

export const schemas = [];

export const blueprintResponses = { 200: blueprints, ...standardErrors() };

export const quoteResponses = {
  200: object({
    blueprints,
    components: array(quote, { description: 'Every fitted component, in ComponentType order.' })
  }, { required: ['blueprints', 'components'] }),
  ...dockedErrors
};

export const workResponses = {
  200: object({
    result,
    blueprints,
    credits_charged: { type: 'integer', description: '0 unless OK.' },
    credits: { type: 'integer', description: 'The balance after the request.' },
    attributes: { ...attributes, description: 'The active ship\'s attributes after the request.' },
    token: { ...tokenProperty, description: 'Only when OK: the session token re-signed with the ship\'s new attributes; use it from now on.' }
  }, { required: ['result', 'blueprints', 'credits_charged', 'credits', 'attributes'] }),
  ...dockedErrors
};
