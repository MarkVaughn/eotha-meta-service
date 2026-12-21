import { gateForbidden, gatePayment, lots, refused, tokenProperty } from './common.js';
import { DOCKED_RECEIPT_CODES, array, claimKeyUnavailable, integer, object, standardErrors, string } from './shared.js';

// Answer schemas of the refiner routes (src/routes/game/refine.js; see src/schemas/shared.js for the rules).

const job = object({
  job_id: string,
  station_id: string,
  system_h3: string,
  yield_bp: integer,
  input_lots: lots,
  output_lots: lots,
  fee_credits: integer,
  created_at_ms: integer,
  ready_at_ms: integer
}, {
  required: [
    'job_id', 'station_id', 'system_h3', 'yield_bp', 'input_lots', 'output_lots', 'fee_credits', 'created_at_ms', 'ready_at_ms'
  ]
});
const hold = { $ref: 'CargoHold#' };

export const schemas = [];

export const jobsResponses = {
  200: object({ jobs: array(job, { description: 'The jobs not yet collected, soonest ready first.' }) }, { required: ['jobs'] }),
  ...standardErrors()
};

export const dropOffResponses = {
  200: object({ job, credits: integer, cargo: hold, token: tokenProperty }, { required: ['job', 'credits', 'cargo', 'token'] }),
  ...standardErrors({ validated: true }),
  402: gatePayment('The balance does not cover the refining fee (code refine_fee_unaffordable). Or:', ['refine_fee_unaffordable'],
    { fee_credits: integer, credits: integer }),
  403: gateForbidden('The docked receipt does not allow it.', [...DOCKED_RECEIPT_CODES]),
  409: refused('There is nothing this dock can refine.', ['no_refiner', 'not_refinable', 'nothing_to_refine']),
  503: claimKeyUnavailable
};

export const collectResponses = {
  200: object({ job, cargo: hold, token: tokenProperty }, { required: ['job', 'cargo', 'token'] }),
  ...standardErrors({ validated: true }),
  402: gatePayment(),
  403: gateForbidden('The docked receipt does not allow it.', [...DOCKED_RECEIPT_CODES]),
  404: refused('No such refine job of this pilot.', ['refine_job_not_found']),
  409: refused('The job cannot be collected now.',
    ['refine_job_collected', 'refine_wrong_station', 'refine_not_ready', 'liquid_storage_required', 'cargo_hold_full'],
    { station_id: string, ready_at_ms: integer, remaining_ms: integer }),
  503: claimKeyUnavailable
};
