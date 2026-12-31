import { COMBAT_OUTCOME_NAMES } from '../config/combat.js';
import { VALIDATION_CODE, crewEffects, crewPayouts, refused, tokenProperty } from './common.js';
import {
  array, boolean, claimKeyUnavailable, enumOf, integer, nullable, object, standardErrors, string
} from './shared.js';
import { leadSource } from './intel.js';

// Answer schemas of /game/combat/settle (src/routes/game/combat.js; see src/schemas/shared.js for the rules). The answer is
// the settlement summary CombatLedger keeps (src/lib/combat-settlement.js applyCombatOutcome), so it is left open and only
// what every summary holds is required.

const open = { additionalProperties: true };
const standingMove = (description) => ({
  ...nullable(object({ factionId: string, delta: integer, standing: integer }, open)),
  description
});

const summary = object({
  combatId: string,
  nonce: string,
  outcome: enumOf(Object.values(COMBAT_OUTCOME_NAMES)),
  completedAtMs: integer,
  settledAtMs: integer,
  recoveryMode: nullable({ type: 'string', description: 'TOWED or DISABLED_RESTORING after a defeat, else null.' }),
  settledLate: boolean,
  towFeeCredits: integer,
  enginesOfflineStartedAtMs: integer,
  enginesOfflineUntilMs: integer,
  grossCredits: integer,
  crewShareCredits: integer,
  netCredits: integer,
  crewPayouts,
  penaltyCreditsCharged: integer,
  fineCreditsCharged: integer,
  captainXp: integer,
  captainLevel: integer,
  reputation: standingMove('The standing the claim moved, or null.'),
  privateering: standingMove('The standing earned under a faction\'s colors, or null.'),
  rivalPatrol: standingMove('The standing Faction Envoy earned for beating a patrol of that faction\'s rival, or null.'),
  strikeWing: standingMove('The standing earned for beating a strike wing of that faction\'s rival, or null.'),
  crime: nullable(object({
    factionId: nullable(string),
    guildId: nullable(string),
    lockoutStationIds: array(string),
    lockoutUntilMs: integer,
    citationIssuedAtMs: integer,
    citationUntilMs: integer
  }, open)),
  guildBan: nullable(object({ guildId: string, offences: integer, untilMs: integer }, open)),
  guildYardLead: nullable(object({ stationId: string, systemH3: string, source: leadSource, learnedAtMs: integer, isNew: boolean }, open)),
  componentHealth: array(object({ type: string, wearPct: integer, healthBefore: integer, healthAfter: integer }, open)),
  crewUpdates: crewEffects,
  credits: { type: 'integer', description: 'The balance now.' },
  replayed: { type: 'boolean', description: 'True when the claim had been settled before: the summary is that first one.' },
  token: tokenProperty
}, { required: ['combatId', 'nonce', 'outcome', 'credits', 'replayed', 'token'], ...open });

export const schemas = [];

export const settleResponses = {
  200: summary,
  ...standardErrors({ validated: true }),
  400: refused('The request failed validation, or does not hold a combat outcome claim.', [VALIDATION_CODE, 'combat_claim_malformed']),
  403: refused('The claim is another pilot\'s, badly signed or can never be settled (problem says why).', ['combat_claim_invalid'],
    { problem: string }),
  404: refused('Combat is not enabled, or the pilot does not exist.', ['combat_disabled', 'pilot_not_found']),
  409: refused('The claim\'s nonce settled another pilot\'s fight.', ['combat_nonce_conflict']),
  503: claimKeyUnavailable
};
