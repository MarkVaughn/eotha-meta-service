import { gateForbidden, gatePayment } from './common.js';
import { array, boolean, claimKeyUnavailable, enumOf, integer, object, standardErrors, string } from './shared.js';

// Answer schemas of the Long Table routes (src/routes/game/long-table.js; see src/schemas/shared.js for the rules).

const values = (prefix, names) => names.map((name) => `${prefix}_${name}`);
const SIGNS = values('LONG_TABLE_SIGN', ['UNSPECIFIED', 'SUN', 'GATE', 'KEY', 'LAMP', 'BLANK']);
const sign = (description) => enumOf(SIGNS, { description });
const strings = array(string);

// An object whose every property is always sent.
const whole = (properties, description) => object(properties, { required: Object.keys(properties), description });

const regular = whole({
  regular_id: string,
  name: string,
  look: string,
  greeting_line: string,
  claim_lines: strings,
  yield_line: string,
  catch_line: string,
  caught_line: string,
  wrong_doubt_line: string,
  close_line: string
});

const second = whole({
  crew_id: string,
  name: string,
  class_id: string,
  rank_id: string,
  quirk_id: string,
  effects: array(enumOf(values('LONG_TABLE_SECOND_EFFECT', ['READS_TELLS', 'SKIPS_FALSE_TELLS', 'SOFTENS_DOUBTS', 'GIVES_PILOT_AWAY']))),
  effect_texts: strings
});

const seat = whole({ seat: integer, regular_id: string, score: integer, catches: integer, cards_left: integer });
const flipped = whole({ sun: integer, gate: integer, key: integer, lamp: integer, blank: integer });

const stepProps = {
  step_no: integer,
  kind: enumOf(values('LONG_TABLE_STEP_KIND', ['DEAL', 'ROUND', 'CLAIM', 'YIELD', 'ACCEPT', 'STAND', 'DOUBT', 'END'])),
  round: integer,
  seat: integer,
  lines: array(whole({ seat: integer, text: string })),
  seats: array(seat),
  flipped
};
const step = object({
  ...stepProps,
  claimer_seat: { type: 'integer', description: 'ACCEPT, STAND and DOUBT.' },
  target_sign: sign('The round\'s sign; absent on DEAL and END.'),
  revealed_sign: sign('DOUBT only: the flipped card.'),
  claim_was_true: { type: 'boolean', description: 'DOUBT only.' },
  tell_cue: { type: 'string', description: 'A regular\'s claim: what the pilot noticed. It may mean nothing.' },
  nervous_cue: { type: 'string', description: 'The pilot\'s claim: the second flinched.' },
  timed_out: { type: 'boolean', description: 'Present and true when the server took this move for the pilot at the deadline.' }
}, { required: Object.keys(stepProps) });

const decision = object({
  decision_no: integer,
  kind: enumOf(values('LONG_TABLE_DECISION_KIND', ['PLAY', 'ANSWER'])),
  claimer_seat: { type: 'integer', description: 'ANSWER only.' },
  deadline_ms: integer,
  time_limit_ms: integer,
  time_left_ms: integer
}, { required: ['decision_no', 'kind', 'deadline_ms', 'time_limit_ms', 'time_left_ms'], description: 'Present while the hand runs.' });

const result = whole({
  place: { type: 'integer', description: '0 when the pilot left.' },
  tied: boolean,
  prize_credits: integer,
  paid_credits: integer,
  standings: array(whole({ seat: integer, place: integer, score: integer, catches: integer })),
  steward_line: string,
  ended_at_ms: integer
}, 'Present once the hand is not running.');

const handProps = {
  hand_id: string,
  status: enumOf(values('LONG_TABLE_HAND_STATUS', ['RUNNING', 'FINISHED', 'LEFT'])),
  round: integer,
  target_sign: sign('The round\'s sign.'),
  lead_seat: integer,
  seats: array(seat),
  regulars: array(regular),
  cards: array(whole({ card_no: integer, sign: sign('The pilot\'s own card.') })),
  flipped,
  last_step_no: integer
};

export const LongTableHand = {
  $id: 'LongTableHand',
  ...object({ ...handProps, second, decision, result }, { required: Object.keys(handProps), description: 'A hand as the pilot may see it.' })
};

export const schemas = [LongTableHand];

const RESULTS = values('LONG_TABLE_ACTION_RESULT', [
  'OK', 'ALREADY_APPLIED', 'TABLE_USED', 'SECOND_UNAVAILABLE', 'NO_HAND', 'HAND_OVER', 'DECISION_CLOSED', 'WRONG_MOVE',
  'CARD_NOT_HELD'
]);

const response = {
  ...object({
    result: enumOf(RESULTS),
    hand: { $ref: 'LongTableHand#', description: 'The pilot\'s latest hand; absent when there is none.' },
    steps: array(step, { description: 'In order, ending at hand.last_step_no.' }),
    terms: { $ref: 'CasinoTerms#', description: 'As they stand after the request.' }
  }, { required: ['result', 'steps', 'terms'] }),
  description: 'What the request did, or why not.'
};

const info = whole({
  regulars: array(regular),
  next_regulars_at_ms: integer,
  table_used_today: boolean,
  hand_running: boolean,
  first_prize_credits: integer,
  second_prize_credits: integer,
  daily_prize_left_credits: { type: 'integer', description: 'What a prize of the table could be paid now.' },
  terms: { $ref: 'CasinoTerms#' },
  seconds: array(second),
  steward_line: string,
  rules_text: string
}, 'The table before sitting down. Deals nothing.');

const docked = (success) => ({
  200: success,
  ...standardErrors({ validated: true }),
  402: gatePayment(),
  403: gateForbidden('The docked receipt is not this pilot\'s, is stale, or is not a casino ringworld\'s.', ['docked_receipt_invalid', 'docked_receipt_expired']),
  503: claimKeyUnavailable
});

export const infoResponses = docked(info);
export const sitResponses = docked(response);
export const handResponses = { 200: response, ...standardErrors() };
export const moveResponses = { 200: response, ...standardErrors({ validated: true }) };
