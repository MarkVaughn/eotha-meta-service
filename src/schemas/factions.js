import { MORALE_BANDS } from '../config/crew-morale.js';
import { FACTION_IDS } from '../config/factions.js';
import {
  HAIL_REFUSAL_CODES, factionsRef, gateForbidden, gatePayment, refused, standings, tokenProperty
} from './common.js';
import {
  array, boolean, claimKeyUnavailable, enumOf, integer, nullable, object, standardErrors, string
} from './shared.js';

// Answer schemas of the faction routes (src/routes/game/factions.js; see src/schemas/shared.js for the rules). A refusal
// of these routes' own carries its code in `error` and a sentence in `message`; the docked gate's and the claim key's
// carry theirs as everywhere else.

const IN_ERROR = 'These refusals name their cause in error, not code.';
const receiptRefusals = 'Refused: docked_receipt_required (also for an expired receipt) or docked_receipt_invalid.';

const permit = object(
  { system_h3: string, faction_id: string, expires_at_ms: integer },
  { required: ['system_h3', 'faction_id', 'expires_at_ms'] }
);

const colorsCrew = array(object({
  crewId: string,
  crewClass: string,
  morale: integer,
  effectiveMorale: integer,
  moraleBand: enumOf(Object.values(MORALE_BANDS)),
  moraleShift: integer
}, { required: ['crewId', 'crewClass', 'morale', 'effectiveMorale', 'moraleBand', 'moraleShift'] }), {
  description: 'Present when the colors shift anybody\'s effective morale.'
});

export const schemas = [];

export const colorsResponses = {
  200: object({
    success: boolean,
    active_colors: nullable({ type: 'string' }),
    factions: factionsRef,
    crew_morale: colorsCrew,
    token: tokenProperty
  }, { required: ['success', 'active_colors', 'factions', 'token'] }),
  ...standardErrors({ validated: true }),
  402: gatePayment(),
  403: gateForbidden(`${receiptRefusals} Or insufficient_reputation. ${IN_ERROR}`, [], { required: integer, current: integer }),
  503: claimKeyUnavailable
};

export const renounceResponses = {
  200: object({
    success: boolean,
    ...Object.fromEntries(FACTION_IDS.map((id) => [`${id}Score`, { type: 'integer', description: `Present when ${id} was renounced.` }])),
    factions: factionsRef,
    token: tokenProperty
  }, { required: ['success', 'factions', 'token'] }),
  ...standardErrors({ validated: true }),
  402: gatePayment(),
  403: gateForbidden(`${receiptRefusals} ${IN_ERROR}`, []),
  409: refused(`The pilot is not that faction's Paragon (not_paragon). ${IN_ERROR}`, null, { factionId: string, current: integer }),
  503: claimKeyUnavailable
};

export const permitsResponses = {
  200: object({ permits: array(permit, { description: 'The permits still running.' }) }, { required: ['permits'] }),
  ...standardErrors()
};

export const permitResponses = {
  200: object({
    success: boolean,
    replayed: boolean,
    permit,
    cost_credits: integer,
    credits: integer,
    factions: factionsRef,
    token: tokenProperty
  }, { required: ['success', 'replayed', 'permit', 'cost_credits', 'credits', 'factions', 'token'] }),
  ...standardErrors({ validated: true }),
  402: gatePayment(`The balance does not cover the permit (error permit_unaffordable). Or:`, [], { cost_credits: integer, credits: integer }),
  403: gateForbidden(
    `Refused: ${HAIL_REFUSAL_CODES.join(', ')}, docked_receipt_invalid, docked_receipt_expired, permit_denied_hostile or permit_denied_enemy_colors. ${IN_ERROR}`,
    [], { faction_id: string, standing: integer, tier: string, active_colors: string }
  ),
  409: refused(`An independent system needs no permit (permit_not_required). ${IN_ERROR}`, null, { system_h3: string }),
  503: claimKeyUnavailable
};

export const violationResponses = {
  200: object({
    success: boolean,
    replayed: boolean,
    faction_id: string,
    system_h3: string,
    reputation_change: integer,
    flagged_until_ms: integer,
    credits: integer,
    standings,
    factions: factionsRef,
    token: tokenProperty
  }, {
    required: [
      'success', 'replayed', 'faction_id', 'system_h3', 'reputation_change', 'flagged_until_ms', 'credits', 'standings', 'factions', 'token'
    ]
  }),
  ...standardErrors({ validated: true }),
  403: refused(`The notice is another pilot's, badly signed or dated in the future (mining_violation_invalid). ${IN_ERROR}`),
  404: refused('The pilot does not exist.', ['pilot_not_found']),
  503: claimKeyUnavailable
};
