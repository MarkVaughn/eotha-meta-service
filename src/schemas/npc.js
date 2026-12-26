import { CARGO_CODES, captainAwardFields, crewEffects, lots, payoutFields, refused, tokenProperty } from './common.js';
import {
  boolean, claimKeyUnavailable, errorBody, integer, nullable, object, standardErrors, string
} from './shared.js';

// Answer schemas of the NPC encounter routes (src/routes/game/npc.js; see src/schemas/shared.js for the rules).

/** src/lib/npc-settlement.js signSettlementVoucher. */
const voucher = object({
  issuer_key_id: string,
  pilot_id: string,
  kind: { type: 'integer', description: 'The NpcSettlementKind number.' },
  receipt_nonce: string,
  amount_credits: integer,
  settled_at_ms: integer,
  signature: string
}, {
  required: ['issuer_key_id', 'pilot_id', 'kind', 'receipt_nonce', 'amount_credits', 'settled_at_ms', 'signature'],
  description: 'The signed proof of the debit that the engine takes.'
});

const unaffordable = errorBody({ cost_credits: integer, credits: integer }, {
  codes: ['insufficient_credits'], description: 'The balance does not cover it.'
});
const noKey = refused(
  'The service cannot verify engine claims (error CLAIM_KEY_NOT_CONFIGURED) or cannot sign vouchers (code npc_voucher_key_not_configured).'
);

export const schemas = [];

export const ransomResponses = {
  200: object({ voucher, credits: integer, replayed: boolean }, { required: ['voucher', 'credits', 'replayed'] }),
  ...standardErrors({ validated: true }),
  402: unaffordable,
  403: refused('The ransom receipt is another pilot\'s or badly signed.', ['npc_ransom_receipt_invalid']),
  409: refused('The nonce settled something else, or the payment window has passed.', ['npc_nonce_conflict', 'npc_payment_expired']),
  503: noKey
};

export const tipResponses = {
  200: object({ voucher, credits: integer, replayed: boolean }, { required: ['voucher', 'credits', 'replayed'] }),
  ...standardErrors({ validated: true }),
  402: unaffordable,
  403: refused('The tip receipt is another pilot\'s or badly signed.', ['npc_tip_receipt_invalid']),
  409: refused('The nonce settled something else, or the payment window has passed.', ['npc_nonce_conflict', 'npc_payment_expired']),
  503: noKey
};

export const tradeResponses = {
  200: object({
    voucher: { ...voucher, description: 'A purchase only.' },
    credits: integer,
    total_credits: { type: 'integer', description: 'A sale only, as are the payout fields.' },
    ...payoutFields,
    crew_morale: crewEffects,
    lots,
    replayed: boolean,
    token: tokenProperty
  }, {
    required: ['credits', 'lots', 'replayed'],
    description: 'A purchase (voucher, credits, lots, replayed) or a sale (credits, the split of the payout, lots, replayed).'
  }),
  ...standardErrors({ validated: true }),
  402: unaffordable,
  403: refused('The trade record is another pilot\'s or badly signed.', ['npc_trade_record_invalid']),
  409: refused('The record cannot be settled.',
    ['npc_nonce_conflict', 'npc_payment_expired', 'npc_purchase_superseded', ...CARGO_CODES, 'credit_overflow']),
  503: noKey
};

export const rescueResponses = {
  200: object({
    credits: integer,
    ...payoutFields,
    giftItems: lots,
    captainXp: integer,
    captainLevel: captainAwardFields.currentLevel,
    traitPointsAvailable: captainAwardFields.traitPointsAvailable,
    reputation: nullable(object({
      factionId: string,
      delta: integer,
      standing: integer
    }, { required: ['factionId', 'delta'] })),
    crew_morale: crewEffects,
    replayed: boolean,
    token: tokenProperty
  }, { required: ['credits', 'grossCredits', 'crewShareCredits', 'netCredits', 'giftItems', 'captainXp', 'reputation', 'replayed'] }),
  ...standardErrors({ validated: true }),
  403: refused('The rescue reward is another pilot\'s or badly signed.', ['npc_rescue_reward_invalid']),
  409: refused('The nonce settled something else, or the balance would overflow.', ['npc_nonce_conflict', 'credit_overflow']),
  503: claimKeyUnavailable
};
