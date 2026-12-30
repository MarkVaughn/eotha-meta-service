import { MORALE_BANDS } from '../config/crew-morale.js';
import { VALIDATION_CODE, crewPayouts, lots, refused, standings, tokenProperty } from './common.js';
import {
  array, boolean, claimKeyUnavailable, enumOf, integer, nullable, object, shoreContactsProperties, standardErrors, string
} from './shared.js';

// Answer schemas of the expedition routes (src/routes/game/expeditions.js; see src/schemas/shared.js for the rules).

/** src/lib/crew-manifest.js signCrewManifest. */
const manifest = object({
  issuer_key_id: string,
  pilot_id: string,
  ship_id: string,
  crew: array(object({
    crew_id: string,
    class_id: string,
    rank_id: string,
    quirk_id: string,
    morale: integer,
    seniority_xp: integer,
    luck: integer
  }, { required: ['crew_id', 'class_id', 'rank_id', 'quirk_id', 'morale', 'seniority_xp', 'luck'] })),
  captain_level: integer,
  issued_at_ms: integer,
  expires_at_ms: integer,
  nonce: string,
  last_claim_nonce: { type: 'string', description: 'Base64; empty before the first expedition result.' },
  signature: string
}, {
  required: [
    'issuer_key_id', 'pilot_id', 'ship_id', 'crew', 'captain_level', 'issued_at_ms', 'expires_at_ms', 'nonce', 'last_claim_nonce',
    'signature'
  ],
  description: 'The signed manifest the client presents to the engine.'
});

/** The first settlement of a claim, as its record keeps it. */
const settlementFields = {
  expedition_id: string,
  outcome_tier: integer,
  gross_credits: integer,
  crew_share_credits: integer,
  net_credits: integer,
  captain_xp: integer,
  settled_at: { type: 'string', description: 'ISO 8601.' }
};

const trauma = object({ type: string, until: { type: 'string', description: 'ISO 8601.' } }, { required: ['type', 'until'] });

const awayMember = object({
  crew_id: string,
  crew_class: string,
  morale_before: integer,
  ...shoreContactsProperties,
  morale: integer,
  morale_band: enumOf(Object.values(MORALE_BANDS)),
  seniority_xp_earned: integer,
  seniority_xp: integer,
  trauma,
  wage_share_credits: integer
}, {
  required: [
    'crew_id', 'crew_class', 'morale_before', 'morale', 'morale_band', 'seniority_xp_earned', 'seniority_xp', 'wage_share_credits'
  ]
});

export const schemas = [];

export const crewManifestResponses = {
  200: object({ manifest }, { required: ['manifest'] }),
  ...standardErrors(),
  409: refused('The last expedition ended too recently.', ['crew_manifest_too_soon'], { not_before_ms: integer, retry_after_ms: integer }),
  503: refused('The service cannot sign crew manifests.', ['crew_manifest_key_not_configured'])
};

export const settleResponses = {
  200: object({
    ...settlementFields,
    credits: { type: 'integer', description: 'The balance after the settlement.' },
    crew_payouts: crewPayouts,
    xp_awarded: integer,
    captain_level: integer,
    crew: array(awayMember),
    reputation: nullable(object({
      sponsor_faction_id: nullable(string),
      rival_faction_id: nullable(string),
      standings
    }, { required: ['sponsor_faction_id', 'rival_faction_id', 'standings'] })),
    recovered_lots: { type: 'integer', description: 'How many lots the expedition added to the hold.' },
    lots,
    recorded: boolean,
    replayed: boolean,
    token: tokenProperty
  }, {
    required: [
      ...Object.keys(settlementFields), 'credits', 'crew_payouts', 'xp_awarded', 'captain_level', 'crew', 'reputation', 'recovered_lots',
      'lots', 'recorded', 'replayed', 'token'
    ]
  }),
  ...standardErrors({ validated: true }),
  400: refused('The request failed validation, or the claim is dated in the future (nothing is recorded).',
    [VALIDATION_CODE, 'away_team_claim_from_future'], { recorded: boolean }),
  403: refused('The claim is another pilot\'s or badly signed.', ['away_team_claim_invalid']),
  409: refused(
    'Already settled (away_team_claim_replayed answers the first settlement), never settleable, or not settleable now.',
    [
      'away_team_claim_replayed', 'away_team_claim_unsettleable', 'away_team_crew_not_aboard', 'away_team_crew_traumatized',
      'away_team_crew_detained',
      'cargo_hold_full', 'credit_overflow'
    ],
    { ...settlementFields, problem: string, recorded: boolean, recorded_at: string, replayed: boolean, crew_ids: array(string) }
  ),
  503: claimKeyUnavailable
};
