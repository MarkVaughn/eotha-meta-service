import { HAIL_REFUSAL_CODES, refused, tokenProperty } from './common.js';
import { array, boolean, claimKeyUnavailable, integer, object, standardErrors, string } from './shared.js';

// Answer schemas of the customs fine routes (src/routes/game/customs.js; see src/schemas/shared.js for the rules).

/** src/lib/customs-fines.js finesView. */
const fineProps = {
  station_id: string,
  faction_id: { type: 'string', description: 'Empty for an independent station.' },
  capture_tier: integer,
  fine_credits: integer,
  owed_credits: integer,
  assessed_at_ms: integer,
  lockout_until_ms: { type: 'integer', description: '0 when the station holds no lockout.' }
};

export const schemas = [];

export const finesResponses = {
  200: object({
    success: boolean,
    owed_credits: integer,
    fines: array(object(fineProps, { required: Object.keys(fineProps) }), { description: 'Unpaid, oldest first.' }),
    credits: integer
  }, { required: ['success', 'owed_credits', 'fines', 'credits'] }),
  ...standardErrors()
};

export const settleResponses = {
  200: object({
    success: boolean,
    paid_credits: integer,
    credits: integer,
    station_ids: array(string, { description: 'The stations whose fines were paid.' }),
    token: tokenProperty
  }, { required: ['success', 'paid_credits', 'credits', 'station_ids', 'token'] }),
  ...standardErrors({ validated: true }),
  402: refused('The balance does not cover the fines.', ['customs_fine_unaffordable'], { owed_credits: integer, credits: integer }),
  403: refused('The hail receipt or docked receipt does not prove where the fines are paid.',
    [...HAIL_REFUSAL_CODES, 'docked_receipt_invalid', 'docked_receipt_expired']),
  503: claimKeyUnavailable
};
