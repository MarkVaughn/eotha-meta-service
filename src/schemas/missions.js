import { CREW_OPINIONS, MORALE_REASONS } from '../config/crew-morale.js';
import { MISSION_TYPES } from '../lib/mission-offer.js';
import {
  CARGO_CODES, VALIDATION_CODE, captainAwardFields, crewEffects, dockedCrewFields, gateForbidden, gatePayment, lots, payoutFields, refused, standings, tokenProperty
} from './common.js';
import {
  DOCKED_RECEIPT_CODES, apiError, array, boolean, claimKeyUnavailable, dictionary, enumOf, integer, nullable, number, object, shoreContactsProperties, standardErrors, string
} from './shared.js';

// Answer schemas of the mission routes (src/routes/game/missions.js; see src/schemas/shared.js for the rules).

const missionType = enumOf(Object.keys(MISSION_TYPES));
/** A visibility or archetype is kept as it was sent: the enum name or its number. */
const enumValue = { type: ['string', 'integer'] };

/** A signed MissionOffer as it is stored: the proto-JSON of eotha-contracts' MissionOffer, snake_case. */
export const MissionOffer = {
  $id: 'MissionOffer',
  ...object({
    mission_id: string,
    type: missionType,
    title: string,
    description: string,
    origin_station_id: string,
    origin_system_h3: string,
    destination_station_id: string,
    destination_system_h3: string,
    destination_node_h3: string,
    destination_lat: number,
    destination_lng: number,
    distance_hexes: integer,
    required_berths: integer,
    duration_limit_ms: integer,
    reward_credits: integer,
    reputation_change: integer,
    faction_id: string,
    expires_at_ms: integer,
    offered_at_ms: integer,
    pilot_id: string,
    signature: string,
    resource_type: string,
    min_grade: integer,
    quantity_m3: number,
    source_body_id: string,
    source_system_h3: string,
    source_node_h3: string,
    source_lat: number,
    source_lng: number,
    visibility: enumValue,
    archetype: enumValue,
    opposed_faction_id: string,
    opposed_reputation_change: integer,
    clandestine_bonus_credits: integer,
    carries_contraband_or_operative: boolean,
    required_flying_colors_faction_id: string,
    unlock_voucher_nonce: string,
    intel_lead_id: string,
    required_standing_score: { type: 'integer', description: 'Assault offers only: the standing with faction_id the mission needs.' },
    recommended_ship_tier: { type: 'integer', description: 'Assault offers only: the hull tier the mission is meant for, 0 for none. Advice, not signed.' }
  }, { required: ['mission_id', 'type'], additionalProperties: true, description: 'The engine\'s signed offer of the mission.' })
};

const activeMissionShape = object({
  mission_id: string,
  player_ship_id: string,
  offer: { $ref: 'MissionOffer#' },
  accepted_at_ms: integer,
  deadline_ms: integer,
  is_completed: boolean
}, { required: ['mission_id', 'player_ship_id', 'offer', 'accepted_at_ms', 'deadline_ms', 'is_completed'] });

export const ActiveMission = { $id: 'ActiveMission', ...activeMissionShape };
const activeRef = { $ref: 'ActiveMission#' };

/** The contract's HostageState (src/lib/hostage.js hostageState). */
const hostageState = object({
  mission_id: string,
  hostage_started_at_ms: integer,
  accrued_penalty: integer,
  as_of_ms: integer,
  required_berths: integer
}, { required: ['mission_id', 'hostage_started_at_ms', 'accrued_penalty', 'as_of_ms', 'required_berths'] });

const termsTable = { reputation_change: integer, cooldown_ms: integer };
const termsOutcome = object(
  { outcome: string, ...termsTable }, { required: ['outcome', 'reputation_change', 'cooldown_ms'] }
);

/** src/lib/abandon-terms.js abandonTermsBody. */
const abandonTerms = object({
  by_type: dictionary(object(termsTable, { required: ['reputation_change', 'cooldown_ms'] }), { description: 'By mission type.' }),
  passage_away_from_origin: termsOutcome,
  hostage_penalty: object({
    base_penalty: dictionary(integer, { description: 'By disembark place.' }),
    minutes_per_point: integer,
    time_penalty_cap: integer
  }, { required: ['base_penalty', 'minutes_per_point', 'time_penalty_cap'] }),
  missions: array(object({
    mission_id: string,
    faction_id: nullable({ type: 'string' }),
    at_origin: termsOutcome,
    away_from_origin: termsOutcome,
    free_cancel: object({
      available: boolean,
      ends_at_ms: { type: 'integer', description: 'Unix time in milliseconds; 0 when no free cancel is available.' }
    }, {
      required: ['available', 'ends_at_ms'],
      description: 'Whether an abandon docked at the origin costs nothing, and until when.'
    })
  }, { required: ['mission_id', 'faction_id', 'at_origin', 'away_from_origin', 'free_cancel'] }))
}, {
  required: ['by_type', 'passage_away_from_origin', 'hostage_penalty', 'missions'],
  description: 'What abandoning costs, in general and for each mission held.'
});

const cancelledMission = object({
  mission_id: string,
  reason: { type: 'string', description: 'format_changed, or expired for a mission too late to hand in.' },
  message: string,
  reputation_change: { type: 'integer', description: 'expired only: the standing change applied when it was closed, negative or 0.' },
  hostage: { ...hostageState, description: 'expired only: a passage\'s party still aboard.' }
}, { required: ['mission_id', 'reason', 'message'] });

export const schemas = [MissionOffer, ActiveMission];

export const cooldownResponses = {
  200: object({
    active: boolean,
    remaining_ms: integer,
    available_at_ms: { type: 'integer', description: 'Unix time in milliseconds; 0 when the station is open.' },
    locked_out: { type: 'boolean', description: 'Present (true) when a station lockout shuts the board.' }
  }, { required: ['active', 'remaining_ms', 'available_at_ms'] }),
  ...standardErrors({ validated: true })
};

export const lockoutsResponses = {
  200: object({
    lockouts: array(object(
      { station_id: string, tier: integer, until_ms: integer, remaining_ms: integer },
      { required: ['station_id', 'tier', 'until_ms', 'remaining_ms'] }
    )),
    guild_bans: array(object(
      { guild_id: string, offences: integer, until_ms: integer, remaining_ms: integer },
      { required: ['guild_id', 'offences', 'until_ms', 'remaining_ms'] }
    ))
  }, { required: ['lockouts', 'guild_bans'] }),
  ...standardErrors()
};

export const crewOpinionsResponses = {
  200: object({
    missions: array(object({
      mission_id: string,
      crew: array(object({
        crew_id: string,
        crew_class: string,
        opinion: enumOf(Object.values(CREW_OPINIONS), {
          description: 'LIKES: only gains. DISLIKES: only losses, not only IDLE. MIXED: both a gain and a loss. BORED: only IDLE. NEUTRAL: no reason.'
        }),
        expected_morale_change: { type: 'integer', description: 'The sum of the reasons, before the 0 to 100 limit.' },
        ...shoreContactsProperties,
        reasons: array(object({
          code: enumOf(Object.values(MORALE_REASONS), {
            description: 'SKILLS_USED: the mission uses their class. HOME_FACTION: in its place, a Loyalist on a mission for their home faction. COVERT_WORK: what accepting a covert mission costs them. AGAINST_HOME_FACTION: a Loyalist sent against their home faction. FACTION_STANDING: the standing the mission moves, by their loyalties. IDLE: unused past their grace.'
          }),
          morale_change: integer
        }, { required: ['code', 'morale_change'] }))
      }, { required: ['crew_id', 'crew_class', 'opinion', 'expected_morale_change', 'reasons'] }), { description: 'The working members aboard.' })
    }, { required: ['mission_id', 'crew'] }), { description: 'In the order of the offers.' })
  }, { required: ['missions'] }),
  ...standardErrors({ validated: true })
};

export const acceptResponses = {
  200: object({
    active: activeRef,
    ...dockedCrewFields,
    crew_morale: { ...crewEffects, description: 'Present only when a covert contract cost crew their morale.' },
    token: tokenProperty
  }, { required: ['active', 'token'] }),
  ...standardErrors({ validated: true }),
  400: refused('The request failed validation, or the ship has too few free berths (code insufficient_berths).',
    [VALIDATION_CODE, 'insufficient_berths'], { available_berths: integer }),
  402: gatePayment(),
  403: gateForbidden('The offer, the receipt, the intel unlock, the ship or the pilot\'s standing does not allow it.', [
    'mission_offer_invalid', ...DOCKED_RECEIPT_CODES, 'not_docked_at_origin', 'intel_unlock_required', 'armed_ship_required',
    'mission_standing_too_low'
  ], {
    factionId: { type: 'string', description: 'The mission\'s sponsor (mission_standing_too_low).' },
    requiredStanding: { type: 'integer', description: 'The standing the mission needs (mission_standing_too_low).' },
    standing: { type: 'integer', description: 'The pilot\'s standing with the sponsor (mission_standing_too_low).' }
  }),
  409: refused('The mission cannot be taken now.', [
    'mission_already_active', 'intel_unlock_used', 'mission_already_unlocked', 'covert_mission_limit_reached', 'mission_limit_reached',
    'origin_on_cooldown', 'mission_already_completed', 'mission_failed_inspection', 'mission_abandoned'
  ], { limit: integer, type: string, remaining_ms: integer }),
  410: refused('The offer or the intel unlock has expired.', ['mission_offer_expired', 'intel_unlock_expired']),
  503: claimKeyUnavailable
};

export const activeResponses = {
  200: object({
    missions: array(activeRef, { description: 'Oldest first.' }),
    limits: dictionary(integer, { description: 'How many missions of each type can be held.' }),
    abandon_terms: abandonTerms,
    active: { ...nullable(activeMissionShape), description: 'The oldest mission held, or null.' },
    standings,
    completed_mission_ids: array(string, { description: 'The missions the pilot completed in the last 24 hours, newest first, at most 200: an offer of one of them cannot be accepted again.' }),
    hostages: array(hostageState, { description: 'Present only while passengers of abandoned passages are aboard.' }),
    cancelled_missions: array(cancelledMission, { description: 'Present only when this read cancelled missions of an old format, or missions have expired since it last listed any.' }),
    token: { ...tokenProperty, description: 'Present only when cancelled_missions lists an expired mission: the session token re-signed with the berths and standings as they now are; use it from now on.' },
    cancelled_mission: { ...cancelledMission, description: 'The first of cancelled_missions.' }
  }, { required: ['missions', 'limits', 'abandon_terms', 'active', 'standings', 'completed_mission_ids'] }),
  ...standardErrors()
};

export const abandonResponses = {
  200: object({
    abandoned: boolean,
    mission_id: string,
    outcome: enumOf(['MISSION_ABANDON_OUTCOME_HOSTAGE', 'MISSION_ABANDON_OUTCOME_CANCELLED']),
    reputation_change: integer,
    hostage: { ...hostageState, description: 'Present when the passengers stay aboard as hostages.' },
    standings,
    crew_morale: crewEffects,
    ...dockedCrewFields,
    token: tokenProperty
  }, { required: ['abandoned', 'mission_id', 'outcome', 'reputation_change', 'standings', 'token'] }),
  ...standardErrors({ validated: true }),
  400: refused('The request failed validation, more than one mission is held and none was named (code mission_id_required), or the mission was closed as expired (code mission_expired).',
    [VALIDATION_CODE, 'mission_id_required', 'mission_expired']),
  402: gatePayment(),
  403: refused('The docked receipt sent is not this pilot\'s or has expired.', ['docked_receipt_invalid', 'docked_receipt_expired']),
  404: { ...apiError, description: 'No such active mission (no code).' },
  503: claimKeyUnavailable
};

const disembarkResult = enumOf([
  'DISEMBARK_RESULT_SUCCESS', 'DISEMBARK_RESULT_RECEIPT_INVALID', 'DISEMBARK_RESULT_RECEIPT_EXPIRED', 'DISEMBARK_RESULT_NOT_HOSTAGE',
  'DISEMBARK_RESULT_UNKNOWN_MISSION'
]);

export const disembarkResponses = {
  200: object({
    result: disembarkResult,
    mission_id: string,
    place: string,
    base_penalty: integer,
    time_penalty: integer,
    hostage_minutes: integer,
    reputation_change: integer,
    standings,
    ...dockedCrewFields,
    token: tokenProperty
  }, {
    required: [
      'result', 'mission_id', 'place', 'base_penalty', 'time_penalty', 'hostage_minutes', 'reputation_change', 'standings', 'token'
    ]
  }),
  ...standardErrors({ validated: true }),
  402: gatePayment(),
  403: gateForbidden('The docked receipt is missing, not this pilot\'s or expired (result says which).', [...DOCKED_RECEIPT_CODES],
    { result: disembarkResult }),
  404: refused('No mission with this id.', ['unknown_mission'], { result: disembarkResult }),
  409: refused('The mission is not in the hostage state.', ['not_hostage'], { result: disembarkResult }),
  503: claimKeyUnavailable
};

export const completeResponses = {
  200: object({
    success: boolean,
    credits: { type: 'integer', description: 'The balance after the payout.' },
    payout: { type: 'integer', description: 'The same as grossCredits.' },
    ...payoutFields,
    clandestineBonusCredits: integer,
    bribe_paid_credits: integer,
    bribe_charged_credits: integer,
    bribe_shortfall_credits: {
      ...integer,
      description: 'Taken from this mission\'s pay for the customs bribes delivered before it that the balance did not cover. Absent when nothing was taken.'
    },
    reputation_change: integer,
    standings,
    ...captainAwardFields,
    crew_morale: crewEffects,
    ...dockedCrewFields,
    lots: { ...lots, description: 'A gather mission only: the stored hold after the delivery.' },
    token: tokenProperty
  }, {
    required: [
      'success', 'credits', 'payout', 'grossCredits', 'crewShareCredits', 'netCredits', 'crewPayouts', 'reputation_change', 'standings',
      'xpGained', 'currentLevel', 'traitPointsAvailable', 'token'
    ]
  }),
  ...standardErrors({ validated: true }),
  400: refused('The request failed validation, or the claim does not match the mission. A claim past the late window, or for a mission closed as expired that customs has since seized, has code mission_expired.',
    [VALIDATION_CODE, 'mission_expired']),
  402: gatePayment(),
  403: refused('The claim is another pilot\'s or badly signed (no code), or the docked receipt sent is not this pilot\'s or has expired.',
    ['docked_receipt_invalid', 'docked_receipt_expired']),
  404: { ...apiError, description: 'No matching active mission (no code).' },
  409: refused('Already completed or the balance would overflow (no code), or the cargo record of a gather claim was refused.',
    [...CARGO_CODES]),
  503: claimKeyUnavailable
};

const reputationChange = object({ faction_id: string, delta: integer }, { required: ['faction_id', 'delta'] });

export const seizureResponses = {
  200: object({
    success: boolean,
    capture_tier: integer,
    inspection_outcome: integer,
    mission_id: nullable({ type: 'string' }),
    mission_failed: boolean,
    fine_credits: { type: 'integer', description: 'The fine taken.' },
    fine_assessed_credits: { type: 'integer', description: 'A fine recorded as owed instead of taken.' },
    fine_unpaid_credits: { type: 'integer', description: 'The part of the fine the balance did not cover.' },
    credits: integer,
    reputation_changes: array(reputationChange),
    standings,
    component_damage: array(object(
      { type: string, points: integer, healthBefore: integer, healthAfter: integer }, { additionalProperties: true }
    )),
    crew_morale: crewEffects,
    detained_crew: nullable(object({ crew_id: string, crew_class: string, until_ms: integer }, { additionalProperties: true })),
    lockout: nullable(object({ station_id: string, until_ms: integer }, { additionalProperties: true })),
    passengers_removed: integer,
    contraband: object({ resource_type: string, quantity_m3: number }, { additionalProperties: true }),
    replayed: { type: 'boolean', description: 'True when the capture had been applied before: this is that first answer.' },
    token: tokenProperty
  }, { required: ['success', 'capture_tier', 'credits', 'standings', 'replayed', 'token'], additionalProperties: true }),
  ...standardErrors({ validated: true }),
  400: refused('The request failed validation, or the seizure time is in the future (no code).', [VALIDATION_CODE]),
  403: { ...apiError, description: 'The claim is another pilot\'s or badly signed (no code).' },
  404: refused('The pilot does not exist.', ['pilot_not_found']),
  409: refused('The mission carries nothing customs could seize.', ['mission_not_inspectable']),
  503: claimKeyUnavailable
};
