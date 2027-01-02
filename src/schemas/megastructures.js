import { MEGASTRUCTURE_KINDS } from '../config/megastructure.js';
import { megastructureKindToJSON } from '../lib/contracts/penalty/eotha/common/v1/sector.js';
import { tokenProperty } from './common.js';
import { array, claimKeyUnavailable, enumOf, integer, number, object, standardErrors } from './shared.js';

// Answer schemas of the megastructure routes (src/routes/game/megastructures.js; see src/schemas/shared.js for the rules).

/** eotha-contracts `MegastructureTrail` as src/lib/trail-view.js journalTrail sends it. */
export const MegastructureTrail = {
  $id: 'MegastructureTrail',
  ...object({
    kind: enumOf(MEGASTRUCTURE_KINDS.map(megastructureKindToJSON)),
    region_h3: { type: 'string', description: 'The H3 Res 5 region: the structure\'s id.' },
    step: enumOf(['RUMOUR', 'EVIDENCE', 'LOCATED', 'FOUND'].map((step) => `MEGASTRUCTURE_TRAIL_STEP_${step}`)),
    tries: { type: 'integer', description: 'Fitting deeds that gave no evidence.' },
    cell_h3: { type: 'string', description: 'The H3 Res 6 area; empty before evidence or a bearing.' },
    system_h3: { type: 'string', description: 'The H3 Res 8 system; empty until located or found.' },
    bearings: array(object({
      system_h3: { type: 'string', description: 'The system the line was taken from.' },
      latitude: number,
      longitude: number,
      bearing_deg: { type: 'number', description: 'Degrees clockwise from true north.' }
    }, { required: ['system_h3', 'latitude', 'longitude', 'bearing_deg'] }), { description: 'At most 2, each from another system, oldest first.' }),
    evidence_chance_pct: { type: 'integer', description: 'As signed on the rumour; 0 when no rumour is recorded.' },
    evidence_guaranteed_try: { type: 'integer', description: 'As signed on the rumour; 0 when no rumour is recorded.' }
  }, {
    required: [
      'kind', 'region_h3', 'step', 'tries', 'cell_h3', 'system_h3', 'bearings', 'evidence_chance_pct', 'evidence_guaranteed_try'
    ]
  })
};

export const schemas = [MegastructureTrail];

const trailRef = { $ref: 'MegastructureTrail#' };

export const journalResponses = {
  200: {
    ...object({
      trails: array(trailRef, { description: 'Every trail the pilot has, kept for good, by region.' }),
      arrival_reward_credits: { ...integer, description: 'What closing a trail pays.' }
    }, { required: ['trails', 'arrival_reward_credits'] }),
    description: 'The journal. Changes nothing.'
  },
  ...standardErrors()
};

export const trailClaimResponses = {
  200: {
    ...object({
      result: enumOf(['RECORDED', 'ALREADY_RECORDED', 'REJECTED'].map((result) => `MEGASTRUCTURE_CLAIM_RESULT_${result}`), {
        description: 'ALREADY_RECORDED: the claim, or another for the same thing, was applied before. REJECTED: a bad signature or fields, another pilot\'s claim, or a mission the pilot never held.'
      }),
      trail: { ...trailRef, description: 'The trail after the claim; absent when rejected and for a structure found without a trail.' },
      credits_awarded: { ...integer, description: 'What this claim\'s event paid, whether this request or the engine\'s report applied it; 0 otherwise.' },
      captain_xp_awarded: integer,
      token: { ...tokenProperty, description: 'Only when an amount awarded is above 0: the session token re-signed with the balance and captain as they now are; use it from now on.' }
    }, { required: ['result', 'credits_awarded', 'captain_xp_awarded'] }),
    description: 'What became of the claim.'
  },
  ...standardErrors({ validated: true }),
  503: claimKeyUnavailable
};
