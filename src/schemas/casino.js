import { HAIL_REFUSAL_CODES, gateForbidden, gatePayment, refused, tokenProperty } from './common.js';
import { boolean, claimKeyUnavailable, enumOf, errorBody, integer, object, standardErrors, string } from './shared.js';
import { CASINO_RESULT } from '../lib/casino.js';

// Answer schemas of the casino routes (src/routes/game/casino.js; see src/schemas/shared.js for the rules).

const termsProps = {
  docking_fee_credits: { type: 'integer', description: 'The docking fee, paid as a berth permit (POST /game/dock/berth).' },
  race_entry_credits: integer,
  race_prize_credits: integer,
  race_target_ms: { type: 'integer', description: 'The time a run must beat.' },
  daily_prize_limit_credits: { type: 'integer', description: 'The most prize credits paid to a pilot in one day. No ticket is sold while no prize still fits.' },
  daily_prize_paid_credits: { type: 'integer', description: 'Paid to this pilot today.' },
  day_resets_at_ms: { type: 'integer', description: 'When today\'s prize and leave limits start again (the next UTC midnight).' },
  leave_price_per_crew_credits: { type: 'integer', description: 'Charged for each crew member aboard below full morale.' },
  leave_crew_count: { type: 'integer', description: 'How many crew aboard grand leave would lift now.' },
  leave_used_today: boolean,
  loan_amount_credits: integer,
  loan_term_ms: integer
};

/** eotha-contracts `CasinoTerms` as src/lib/casino.js casinoTerms sends it. */
export const CasinoTerms = {
  $id: 'CasinoTerms',
  ...object({
    ...termsProps,
    loan: object({
      amount_credits: { type: 'integer', description: 'What must be repaid, all at once and with no interest.' },
      taken_at_ms: integer,
      due_at_ms: { type: 'integer', description: 'Overdue after this.' }
    }, { required: ['amount_credits', 'taken_at_ms', 'due_at_ms'], description: 'The unpaid loan; absent when there is none.' })
  }, { required: Object.keys(termsProps) })
};

const ticketProps = {
  issuer_key_id: string,
  pilot_id: string,
  station_entity_id: string,
  system_h3: string,
  entry_fee_credits: integer,
  prize_credits: integer,
  target_ms: integer,
  issued_at_ms: integer,
  expires_at_ms: { type: 'integer', description: 'A run must be asked for before this.' },
  nonce: { type: 'string', description: 'Base64 of the 16 nonce bytes.' },
  signature: { type: 'string', description: 'Base64 Ed25519 signature over the ticket.' }
};

export const CasinoRaceTicket = {
  $id: 'CasinoRaceTicket',
  ...object(ticketProps, {
    required: Object.keys(ticketProps),
    description: 'A ticket to one run of the Inner Track, signed with this service\'s voucher key; the client relays it unchanged to the engine.'
  })
};

export const schemas = [CasinoTerms, CasinoRaceTicket];

export const termsResponses = {
  200: { $ref: 'CasinoTerms#', description: 'The terms as they stand. Changes nothing.' },
  ...standardErrors()
};

const service = (description, extra = {}) => ({
  ...object({
    result: enumOf(Object.values(CASINO_RESULT), { description: 'Only CASINO_SERVICE_RESULT_OK changes the pilot\'s balance.' }),
    terms: { $ref: 'CasinoTerms#', description: 'As they stand after the request.' },
    ticket: { $ref: 'CasinoRaceTicket#', description: 'Only on an OK race purchase.' },
    credits_charged: { ...integer, description: 'Race entry, leave or repayment; otherwise 0.' },
    credits_received: { ...integer, description: 'A race prize or the loan; otherwise 0. Unpaid customs fines are still taken out of it.' },
    token: { ...tokenProperty, description: 'Only on an OK answer: the session token re-signed with the balance, crew and loan as they now are; use it from now on.' },
    ...extra
  }, { required: ['result', 'terms', 'credits_charged', 'credits_received'] }),
  description
});

const notCasino = 'The docked receipt is not this pilot\'s, is stale, or is not a casino ringworld\'s.';
const dockedCodes = ['docked_receipt_invalid', 'docked_receipt_expired'];
const docked = (description, extra) => ({
  200: service(description, extra),
  ...standardErrors({ validated: true }),
  402: gatePayment(),
  403: gateForbidden(notCasino, dockedCodes),
  503: claimKeyUnavailable
});

export const raceResponses = {
  ...docked('A ticket sold, or why not.'),
  503: errorBody(
    { error: string },
    { description: 'The engine claim public key (error CLAIM_KEY_NOT_CONFIGURED) or the voucher signing key (code casino_ticket_key_not_configured) is not configured.' }
  )
};
export const leaveResponses = docked('Grand leave taken, or why not.', {
  docking: { $ref: 'CrewDocking#', description: 'Present only on an OK answer whose receipt was a new dock the crew were credited with (applied is true).' }
});
export const loanResponses = docked('The loan paid out, or why not.');

export const settleRaceResponses = {
  200: service('The ticket settled, by this request or before it, or why not.'),
  ...standardErrors({ validated: true }),
  503: claimKeyUnavailable
};

export const repayResponses = {
  200: service('The loan repaid, or why not.'),
  ...standardErrors({ validated: true }),
  403: refused('The hail receipt or docked receipt does not prove a casino.', [...HAIL_REFUSAL_CODES, ...dockedCodes]),
  503: claimKeyUnavailable
};
