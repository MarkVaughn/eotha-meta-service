import { RETIREMENT_TIERS, SUCCESSOR_TYPES } from '../config/captain.js';
import { RANKS } from '../config/crew.js';
import {
  BERTH_UNPAID_CODE, array, berthUnpaidProps, claimKeyUnavailable, dictionary, enumOf, integer, nullable, object, standardErrors, string
} from './shared.js';
import { berthUnpaid, dockedForbidden, refusalBody, shipAttributes, token } from './captain.js';

// Answer schemas of the captain-retirement routes (src/routes/game/captain-retirement.js; see src/schemas/shared.js for the
// rules). Like the captain routes they answer a refusal as { error: <code>, message, ...details } (see src/schemas/captain.js);
// the captain view is CaptainView and the doctrine catalog entry CaptainLegacyDoctrine, both defined there.

const TIERS = Object.values(RETIREMENT_TIERS);

// A Legacy Doctrine with whether it is in force (src/lib/retirement.js doctrineView, plus the retired captain's activeDoctrine).
const doctrineProperties = {
  id: string,
  name: string,
  tier: { type: 'integer', description: '1, or 2 which needs a master retirement.' },
  summary: string,
  active: { type: 'boolean', description: 'Whether the doctrine is in force.' }
};

/** What the client shows of a retired captain: the permanent dossier (src/lib/retirement.js retiredCaptainView). */
export const RetiredCaptainView = {
  $id: 'CaptainRetiredCaptain',
  type: 'object',
  description: 'A retired captain in the Hall of Command.',
  properties: {
    id: { type: 'string', description: 'The retired captain id; POST /game/captain/doctrine names it.' },
    name: string,
    originType: enumOf(['STARTER', ...Object.values(SUCCESSOR_TYPES)]),
    promotedFromCrewId: nullable({ type: 'string' }),
    innate: nullable(object({
      crewClass: string,
      rank: enumOf(RANKS),
      quirkId: nullable({ type: 'string' })
    }, { required: ['crewClass', 'rank', 'quirkId'], description: 'The class and rank the captain was promoted from; null for a captain who was not.' })),
    finalLevel: integer,
    finalXp: integer,
    retirementTier: enumOf(TIERS),
    missionsCompleted: integer,
    unlockedTraits: array(string, { description: 'The ids of the traits the captain had unlocked, those since retired among them.' }),
    retiredTraits: array(object({ id: string, name: string }, { required: ['id', 'name'] }),
      { description: 'The ids in unlockedTraits that are no longer offered, with their names. Present only when there are any.' }),
    capstoneTraitId: nullable({ type: 'string', description: 'The Tier III capstone the captain held, if any.' }),
    legacyDoctrine: nullable(object(doctrineProperties, {
      required: ['active'],
      description: 'The Legacy Doctrine the captain left; null while its slot is empty. id, name, tier and summary describe the doctrine and are absent only for a doctrine this service no longer knows.'
    })),
    factionStandings: dictionary({ type: 'number' }, { description: "The pilot's standing with each great faction (alpha, beta, gamma) when the captain retired." }),
    primaryFactionId: nullable({ type: 'string', description: 'The faction the captain stood highest with; null when above neutral with none.' }),
    retiredAtStationId: nullable({ type: 'string' }),
    retiredAtSystemH3: nullable({ type: 'string' }),
    assignmentStatus: { type: 'string', description: 'RETIRED_IDLE.' },
    assignedSpaceshipId: nullable({ type: 'string' }),
    retiredAt: { type: 'string', description: 'ISO time.' }
  },
  required: [
    'id', 'name', 'originType', 'promotedFromCrewId', 'innate', 'finalLevel', 'finalXp', 'retirementTier', 'missionsCompleted',
    'unlockedTraits', 'capstoneTraitId', 'legacyDoctrine', 'factionStandings', 'primaryFactionId', 'retiredAtStationId',
    'retiredAtSystemH3', 'assignmentStatus', 'assignedSpaceshipId', 'retiredAt'
  ]
};

export const schemas = [RetiredCaptainView];

const retiredCaptain = { $ref: 'CaptainRetiredCaptain#' };
const captain = { $ref: 'CaptainView#' };
const activeDoctrineIds = array(string, { description: 'The ids of the Legacy Doctrines in force, each once.' });

// --- GET /game/captain/retired ---------------------------------------------------------------------------------------

export const retiredResponses = {
  200: {
    ...object({
      retiredCaptains: array(retiredCaptain, { description: 'Every captain the pilot has retired, oldest first.' }),
      activeDoctrineIds,
      maxActiveDoctrines: { type: 'integer', description: 'How many Legacy Doctrines may be in force at once.' },
      doctrines: array({ $ref: 'CaptainLegacyDoctrine#' }, { description: 'The catalog of Legacy Doctrines.' })
    }, { required: ['retiredCaptains', 'activeDoctrineIds', 'maxActiveDoctrines', 'doctrines'] }),
    description: "The Hall of Command: the pilot's retired captains and the Legacy Doctrines."
  },
  ...standardErrors({ validated: false })
};

// --- POST /game/captain/retire ---------------------------------------------------------------------------------------

const STALE = ['docked_receipt_stale'];
const STALE_DESCRIPTION = 'the receipt is for a dock older than the last one this ship settled at (docked_receipt_stale); ';

export const retireResponses = {
  200: {
    ...object({
      replayed: { type: 'boolean', description: 'Only true when this docked receipt had already retired a captain: nothing changed, and the answer carries the retirement made then (retiredCaptain, captain, credits).' },
      retiredCaptain,
      captain: { ...captain, description: 'The successor now in command.' },
      retirementTier: { type: 'string', enum: TIERS, description: 'Absent on a replay.' },
      feeCredits: { type: 'integer', description: 'The early-discharge fee charged; 0 for an honors or master retirement. Absent on a replay.' },
      credits: { type: 'integer', description: 'The balance after the fee.' },
      doctrine: {
        ...object(doctrineProperties, { required: ['active'] }),
        description: 'The Legacy Doctrine the retired captain left, when one was named. Absent on a replay.'
      },
      promoted: {
        ...object({
          crewId: string,
          name: string,
          crewClass: string,
          rank: enumOf(RANKS),
          quirk: { type: 'string', description: "The key of the member's quirk." }
        }, { required: ['crewId', 'name', 'crewClass', 'rank'] }),
        description: 'The crew member who succeeded, when one did. Absent on a replay.'
      },
      resigned: array(object({
        crewId: string,
        name: string,
        crewClass: string,
        rank: enumOf(RANKS)
      }, { required: ['crewId', 'name', 'crewClass', 'rank'] }), { description: 'The ambitious Masters passed over, who left the crew. Absent on a replay.' }),
      activeDoctrineIds: { ...activeDoctrineIds, description: 'The Legacy Doctrines now in force. Absent on a replay.' },
      ship_attributes: shipAttributes,
      token
    }, { required: ['retiredCaptain', 'captain', 'credits', 'ship_attributes', 'token'] }),
    description: 'The captain is retired and the successor installed; or, with replayed true, the retirement an earlier request with the same docked receipt made.'
  },
  ...standardErrors({ validated: true }),
  400: refusalBody({
    eligibleTier: { type: 'string', description: 'The tier the captain\'s level qualifies for (retirement_tier_mismatch).' },
    level: { type: 'integer', description: "The captain's level (retirement_tier_mismatch, retirement_tier_required)." },
    retirementTier: { type: 'string', description: 'The tier to name (retirement_tier_required), or the tier that unlocks no doctrine (doctrine_not_available).' },
    feeCredits: { type: 'integer', description: 'The early-discharge fee (retirement_tier_required).' },
    legacyDoctrineId: { type: 'string', description: 'The doctrine that needs a master retirement (doctrine_tier_locked).' },
    rank: { type: 'string', description: "The crew member's rank (insufficient_rank_for_promotion)." },
    eligibleRanks: array(string, { description: 'The ranks that may be promoted (insufficient_rank_for_promotion).' }),
    minMorale: { type: 'integer', description: 'The morale a successor needs (insufficient_morale_for_promotion).' },
    currentMorale: { type: 'integer', description: "The crew member's morale (insufficient_morale_for_promotion)." }
  }, {
    description: 'The request failed validation (code FST_ERR_VALIDATION), or the retirement is not possible as asked: see the error codes. Nothing changes.',
    errors: [
      'successor_crew_required', 'successor_crew_not_allowed', 'successor_name_not_allowed', 'retirement_tier_required', 'retirement_tier_mismatch',
      'insufficient_rank_for_promotion', 'insufficient_morale_for_promotion', 'doctrine_not_available', 'doctrine_tier_locked'
    ],
    codes: ['FST_ERR_VALIDATION']
  }),
  402: refusalBody({
    ...berthUnpaidProps,
    requiredCredits: { type: 'integer', description: 'The early-discharge fee the balance does not cover (insufficient_credits).' }
  }, {
    description: "The balance does not cover the early-discharge fee (error insufficient_credits), or the guild shipyard's berth fee is unpaid (code berth_fee_unpaid). Nothing changes.",
    errors: ['insufficient_credits'],
    codes: [BERTH_UNPAID_CODE]
  }),
  403: dockedForbidden(STALE, STALE_DESCRIPTION),
  404: refusalBody({}, { description: "The successor is not on the pilot's roster (error crew_not_found).", errors: ['crew_not_found'] }),
  409: refusalBody({
    detainedUntil: { type: 'string', description: 'ISO time the hold on the successor ends (crew_detained).' },
    maxActiveDoctrines: { type: 'integer', description: 'The limit (doctrine_limit_reached).' },
    activeDoctrineIds: { ...activeDoctrineIds, description: 'The doctrines in force (doctrine_limit_reached).' }
  }, {
    description: 'The pilot holds a mission (captain_locked_by_active_mission), customs hold the successor (crew_detained), or the doctrine limit is reached (doctrine_limit_reached).',
    errors: ['captain_locked_by_active_mission', 'crew_detained', 'doctrine_limit_reached']
  }),
  503: claimKeyUnavailable
};

// --- POST /game/captain/doctrine -------------------------------------------------------------------------------------

export const doctrineResponses = {
  200: {
    ...object({
      retiredCaptain,
      activeDoctrineIds: { ...activeDoctrineIds, description: 'The Legacy Doctrines now in force.' },
      ship_attributes: shipAttributes,
      token
    }, { required: ['retiredCaptain', 'activeDoctrineIds', 'ship_attributes', 'token'] }),
    description: "The retired captain's doctrine is chosen (if its slot was empty) and switched on or off."
  },
  ...standardErrors({ validated: true }),
  400: refusalBody({
    legacyDoctrineId: { type: 'string', description: 'The doctrine that needs a master retirement (doctrine_tier_locked).' }
  }, {
    description: 'The request failed validation (code FST_ERR_VALIDATION), or the doctrine needs a master retirement (error doctrine_tier_locked).',
    errors: ['doctrine_tier_locked'],
    codes: ['FST_ERR_VALIDATION']
  }),
  402: berthUnpaid,
  403: dockedForbidden(STALE, STALE_DESCRIPTION),
  404: refusalBody({}, { description: 'No such retired captain on the pilot\'s record (error retired_captain_not_found).', errors: ['retired_captain_not_found'] }),
  409: refusalBody({
    retirementTier: { type: 'string', description: 'The retired captain\'s tier (no_doctrine_slot).' },
    legacyDoctrineId: { type: 'string', description: 'The doctrine the slot already holds (doctrine_already_chosen).' },
    maxActiveDoctrines: { type: 'integer', description: 'The limit (doctrine_limit_reached).' },
    activeDoctrineIds: { ...activeDoctrineIds, description: 'The doctrines in force (doctrine_limit_reached).' }
  }, {
    description: 'The retired captain left no doctrine slot (no_doctrine_slot) or has chosen no doctrine yet (no_doctrine_unlocked), the slot already holds another doctrine (doctrine_already_chosen), or the limit on doctrines in force is reached (doctrine_limit_reached).',
    errors: ['no_doctrine_slot', 'no_doctrine_unlocked', 'doctrine_already_chosen', 'doctrine_limit_reached']
  }),
  503: claimKeyUnavailable
};

// --- POST /game/captain/jury-rig -------------------------------------------------------------------------------------

export const juryRigResponses = {
  200: {
    ...object({
      captain,
      ship_attributes: shipAttributes,
      token
    }, { required: ['captain', 'ship_attributes', 'token'] }),
    description: "The Engineer captain's overdriven components are set (replacing the earlier selection); the token carries the attributes."
  },
  ...standardErrors({ validated: true }),
  402: berthUnpaid,
  403: dockedForbidden(STALE, STALE_DESCRIPTION),
  409: refusalBody({
    slots: { type: 'integer', description: 'How many components the captain may overdrive (jury_rig_slots_exceeded).' },
    componentType: { type: 'string', description: 'The component that is not installed (COMPONENT_NOT_INSTALLED) or already at Tier 5 (jury_rig_already_max_tier).' }
  }, {
    description: 'The captain was not promoted from an Engineer (captain_not_engineer), more components than its rank allows were named (jury_rig_slots_exceeded), one is not installed (COMPONENT_NOT_INSTALLED) or one is already at Tier 5 (jury_rig_already_max_tier).',
    errors: ['captain_not_engineer', 'jury_rig_slots_exceeded', 'COMPONENT_NOT_INSTALLED', 'jury_rig_already_max_tier']
  }),
  503: claimKeyUnavailable
};

