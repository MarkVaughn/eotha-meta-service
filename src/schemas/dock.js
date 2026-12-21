import { BERTH_FEE_CREDITS } from '../config/docking.js';
import { array, boolean, errorBody, integer, object, standardErrors, stationLockoutProps } from './shared.js';

// Answer schemas of the dock routes (src/routes/game/dock.js; see src/schemas/shared.js for the rules).

/** A berth permit as src/lib/berth-permit.js signBerthPermit sends it: the proto fields of eotha-contracts' BerthPermit, snake_case. */
export const DockBerthPermit = {
  $id: 'DockBerthPermit',
  type: 'object',
  description: 'A guild shipyard berth permit signed with this service\'s voucher key. The engine docks the pilot at the yard only with it; the client relays it unchanged.',
  properties: {
    issuer_key_id: { type: 'string', description: 'The id of the voucher key that signed the permit.' },
    pilot_id: { type: 'string', description: 'The pilot the permit is bound to.' },
    station_entity_id: { type: 'string', description: 'The yard, as a lower case hyphenated UUID.' },
    system_h3: { type: 'string', description: 'The H3 cell of the yard\'s system.' },
    fee_credits: { type: 'integer', description: 'The fee the permit was bought for.' },
    issued_at_ms: { type: 'integer', description: 'Unix time in milliseconds.' },
    expires_at_ms: { type: 'integer', description: 'Unix time in milliseconds; one hour after issue.' },
    nonce: { type: 'string', description: 'Base64 of the 16 nonce bytes.' },
    signature: { type: 'string', description: 'Base64 Ed25519 signature over the permit.' },
    clearance_code: { type: 'string', description: 'The permit\'s display string (BP- and 4 characters); never a credential.' }
  },
  required: [
    'issuer_key_id', 'pilot_id', 'station_entity_id', 'system_h3', 'fee_credits', 'issued_at_ms', 'expires_at_ms', 'nonce', 'signature',
    'clearance_code'
  ]
};

export const schemas = [DockBerthPermit];

const permitRef = { $ref: 'DockBerthPermit#' };

const voucherKeyMissing = (extra = {}) => errorBody({}, {
  description: `The service has no voucher signing key configured, so it issues and lists no berth permits (code berth_permit_key_not_configured). ${extra.more ?? ''}`.trim(),
  codes: ['berth_permit_key_not_configured', ...(extra.codes ?? [])]
});

export const listPermitsResponses = {
  200: {
    ...object({
      fee_credits: { ...integer, description: `The berth fee (${BERTH_FEE_CREDITS} credits).` },
      permits: { ...array(permitRef), description: 'The pilot\'s permits that have not expired, the latest expiry first.' },
      credits: { ...integer, description: 'The pilot\'s balance.' }
    }, { required: ['fee_credits', 'permits', 'credits'] }),
    description: 'The fee and the permits the pilot still holds. Changes nothing.'
  },
  ...standardErrors({ validated: false }),
  503: voucherKeyMissing()
};

export const buyBerthResponses = {
  200: {
    ...object({
      success: boolean,
      station_id: { type: 'string', description: 'The yard the hail receipt was issued at.' },
      fee_credits: { ...integer, description: 'The berth fee.' },
      charged_credits: { ...integer, description: 'What this request charged: the fee, or 0 when it was answered with a permit already bought.' },
      replayed: { ...boolean, description: 'True when no fee was charged: the receipt had bought a permit before, or the pilot already held a permit for the yard with enough time left.' },
      permit: permitRef,
      credits: { ...integer, description: 'The balance after the payment.' }
    }, { required: ['success', 'station_id', 'fee_credits', 'charged_credits', 'replayed', 'permit', 'credits'] }),
    description: 'The berth permit for the hailed yard.'
  },
  ...standardErrors({ validated: true }),
  402: errorBody({
    fee_credits: { type: 'integer', description: 'The berth fee.' },
    credits: { type: 'integer', description: 'The pilot\'s balance.' }
  }, { description: 'The balance does not cover the berth fee; nothing is charged.', codes: ['insufficient_credits'] }),
  403: errorBody(stationLockoutProps, {
    description: 'The hail receipt is not this pilot\'s or not signed by the engine, was not issued for a guild shipyard berth, names another station than `stationId`, or is stale (issued more than 60 seconds ago, or in the future beyond the clock skew) and has bought no permit before; or the yard has locked the pilot out, or the mercenary guild has banned the pilot (code station_locked_out; guild_id names the guild when its ban refused). Nothing is charged.',
    codes: ['hail_receipt_invalid', 'hail_receipt_wrong_intent', 'hail_receipt_wrong_station', 'hail_receipt_expired', 'station_locked_out']
  }),
  503: voucherKeyMissing({
    more: 'Or the engine claim public key is not configured (error CLAIM_KEY_NOT_CONFIGURED, with no code). Nothing is charged.',
    codes: []
  })
};
