import { SUCCESSOR_TYPES } from '../config/captain.js';
import { ENGINEER_JURY_RIG_TYPES, RANKS } from '../config/crew.js';
import { CREW_GENDERS } from '../config/crew-names.js';
import {
  BERTH_UNPAID_CODE, DOCKED_RECEIPT_CODES, STATION_LOCKOUT_CODE, array, berthUnpaidProps, boolean, claimKeyUnavailable,
  dictionary, enumOf, errorBody, integer, nullable, number, object, shoreContactsProperties, standardErrors, stationLockoutProps, string
} from './shared.js';
import { leaveFields } from './crew.js';

// Answer schemas of the captain routes (src/routes/game/captain.js; see src/schemas/shared.js for the rules). The captain view,
// the retired-captain dossier and the refusal helpers are also used by src/schemas/captain-retirement.js.
//
// The captain routes answer a refusal as { error: <code>, message, ...details }: the code is the `error`, and there is no `code`
// property. Only the docked gate's refusals (a station lockout, an unpaid guild berth) put the code in `code` and a sentence in
// `error`, as every other route does.

const CAPTAIN_ORIGINS = ['STARTER', ...Object.values(SUCCESSOR_TYPES)];
const MORALE_BANDS = ['INSPIRED', 'NOMINAL', 'DISGRUNTLED', 'MUTINOUS', 'RESIGNED'];

/** What the client shows of a captain (src/lib/captain.js captainView). */
export const CaptainView = {
  $id: 'CaptainView',
  type: 'object',
  description: 'A captain: who commands the ship, the level its XP has reached and the traits it has unlocked.',
  properties: {
    name: { type: 'string', description: "The pilot's own name for a starter captain, the promoted crew member's name, or 'Academy Recruit'." },
    originType: enumOf(CAPTAIN_ORIGINS, { description: 'How this captain came to command.' }),
    innate: {
      ...object({
        crewClass: { type: 'string', description: 'The crew class the captain was promoted from.' },
        rank: enumOf(RANKS, { description: 'The rank it held; its class effects apply at this rank.' }),
        quirkId: nullable({ type: 'string', description: 'The crew quirk it keeps: its effects on the ship, mission rewards, reputation and customs stay in force, helpful and harmful alike; its morale, pay, retention, seniority and expedition effects do not apply to a captain.' }),
        juryRig: {
          ...object({
            slots: { type: 'integer', description: 'How many components the captain may overdrive (by rank).' },
            selectedComponentTypes: array(enumOf(ENGINEER_JURY_RIG_TYPES), { description: 'The components overdriven now; set with POST /game/captain/jury-rig.' })
          }, { required: ['slots', 'selectedComponentTypes'] }),
          description: 'Only for a captain promoted from an Engineer.'
        }
      }, { required: ['crewClass', 'rank', 'quirkId'] }),
      description: 'Only for a captain promoted from the crew: the class and rank it brings to the bridge.'
    },
    pilotQuirk: {
      ...object({ id: string, name: string }, { required: ['id', 'name'] }),
      description: 'Only when the captain has a pilot quirk.'
    },
    level: { type: 'integer', description: 'Derived from xp.' },
    xp: integer,
    xpForLevel: { type: 'integer', description: 'The XP at which this level began.' },
    xpForNextLevel: nullable({ type: 'integer', description: 'The XP of the next level; null at the maximum level.' }),
    unlockedTraits: array(string, { description: 'The ids of the traits unlocked, in the order they were chosen.' }),
    traitPoints: { type: 'integer', description: 'Points earned in all: one per level from 2.' },
    traitPointsAvailable: { type: 'integer', description: 'Points not yet spent.' },
    missionsCompleted: integer
  },
  required: [
    'name', 'originType', 'level', 'xp', 'xpForLevel', 'xpForNextLevel', 'unlockedTraits', 'traitPoints', 'traitPointsAvailable',
    'missionsCompleted'
  ]
};

/** A Legacy Doctrine of the catalog (src/config/captain.js LEGACY_DOCTRINES). */
export const LegacyDoctrine = {
  $id: 'CaptainLegacyDoctrine',
  type: 'object',
  properties: {
    id: string,
    name: string,
    tier: { type: 'integer', description: '1, or 2 which needs a master retirement.' },
    summary: string
  },
  required: ['id', 'name', 'tier', 'summary']
};

const quirkModifiers = { wageShareBp: number, signingBonusPct: integer, startingMorale: number, classModifier: number, luck: number };

/** A crew member as src/lib/crew.js crewMemberView shows them, which POST /game/captain/rest answers for the crew aboard. */
export const CaptainCrewMember = {
  $id: 'CaptainCrewMember',
  type: 'object',
  description: 'A crew member aboard, as the crew routes show them.',
  properties: {
    id: string,
    name: string,
    gender: enumOf(CREW_GENDERS, { description: 'Absent on a member hired before genders were stored.' }),
    crewClass: string,
    className: string,
    rank: enumOf(RANKS),
    quirk: object({
      id: string,
      key: string,
      name: string,
      category: string,
      summary: string,
      modifiers: object(quirkModifiers, { required: Object.keys(quirkModifiers) })
    }, { required: ['id', 'key', 'name', 'category', 'summary', 'modifiers'] }),
    status: enumOf(['ACTIVE', 'STANDBY']),
    morale: { type: 'integer', description: 'The stored morale, 0 to 100.' },
    moraleBand: enumOf(MORALE_BANDS),
    moraleMult: { type: 'number', description: "The multiplier the member's class effects are scaled by." },
    effectiveMorale: { type: 'number', description: "Only while the pilot flies colors that shift this member's morale; moraleBand and moraleMult follow it." },
    colors: {
      ...object({
        factionId: nullable({ type: 'string' }),
        moraleShift: number
      }, { required: ['factionId', 'moraleShift'] }),
      description: 'Only with effectiveMorale: the colors flown and the shift they give.'
    },
    loyalty: dictionary({ type: 'integer' }, { description: 'Loyalty to each great faction (alpha, beta, gamma), 0 to 100.' }),
    luck: integer,
    seniorityXp: integer,
    unutilizedStreak: integer,
    unpaidArrearsCredits: integer,
    pendingStipendCredits: integer,
    detained: { type: 'boolean', description: 'Only while customs hold the member (true).' },
    detainedUntil: { type: 'string', description: 'Only while detained: ISO time the hold ends.' },
    traumaUntil: nullable({ type: 'string', description: 'ISO time the expedition trauma ends; null when not incapacitated.' }),
    traumaType: nullable({ type: 'string' }),
    juryRig: {
      ...object({
        selectedComponentTypes: array(string),
        slots: integer,
        active: boolean
      }, { required: ['selectedComponentTypes', 'slots', 'active'] }),
      description: 'Only for an Engineer.'
    },
    promotion: nullable(object({
      toRank: string,
      requiredXp: number,
      feeCredits: integer
    }, { required: ['toRank', 'requiredXp', 'feeCredits'], description: 'What promoting the member costs; null for a Master.' })),
    capabilities: array(object({
      capability: string,
      rank: string,
      unlocked: boolean,
      active: boolean
    }, { required: ['capability', 'rank', 'unlocked', 'active'] })),
    homeFactionId: string,
    hiredAtStationId: string,
    hiredAt: { type: 'string', description: 'ISO time.' },
    effects: array(object({
      attribute: string,
      kind: enumOf(['add', 'pct']),
      value: number
    }, { required: ['attribute', 'kind', 'value'] })),
    baseWageShareBp: integer,
    effectiveWageShareBp: integer
  },
  required: [
    'id', 'name', 'crewClass', 'className', 'rank', 'quirk', 'status', 'morale', 'moraleBand', 'moraleMult', 'loyalty', 'luck',
    'seniorityXp', 'unutilizedStreak', 'unpaidArrearsCredits', 'pendingStipendCredits', 'traumaUntil', 'traumaType', 'promotion',
    'capabilities', 'homeFactionId', 'hiredAtStationId', 'hiredAt', 'effects', 'baseWageShareBp', 'effectiveWageShareBp'
  ]
};

export const schemas = [CaptainView, LegacyDoctrine, CaptainCrewMember];

// --- Refusals shared with the captain-retirement routes -------------------------------------------------------------

/**
 * A refusal body whose `error` is the code (the captain routes' own refusals; `errors` lists them), with the extra properties
 * the refusals carry. `codes` lists the values of `code`, which only the docked gate's refusals send.
 */
export function refusalBody(extra, { errors = [], codes, description } = {}) {
  const body = errorBody(extra, { codes, description });
  body.properties.code = {
    type: 'string',
    ...(codes && { enum: [...codes] }),
    description: codes ? 'Present only on ' + codes.join(', ') + '.' : 'Not sent by this refusal.'
  };
  body.properties.error = {
    type: 'string',
    description: errors.length > 0
      ? 'The refusal code, one of: ' + errors.join(', ') + '. A station lockout or an unpaid berth answers a sentence here and the code in `code`.'
      : 'A sentence; the code is in `code`.'
  };
  return body;
}

export const RECEIPT_ERRORS = [...DOCKED_RECEIPT_CODES.filter((code) => code !== 'docked_receipt_expired'), 'docked_receipt_wrong_station'];

/** The 403 of a docked captain route: the receipt's refusals (in `error`) and the docked gate's lockout (in `code`). */
export const dockedForbidden = (extraErrors = [], extraDescription = '') => refusalBody(stationLockoutProps, {
  description: "The docked receipt is missing (docked_receipt_required, which also answers an expired receipt), not this pilot's (docked_receipt_invalid) or for another station than the stationId sent (docked_receipt_wrong_station); " +
    extraDescription + 'or the station, or at the guild shipyard the mercenary guild, has locked the pilot out (code station_locked_out).',
  errors: [...RECEIPT_ERRORS, ...extraErrors],
  codes: [STATION_LOCKOUT_CODE]
});

/** The 402 of a docked captain route that charges nothing of its own: only the guild shipyard's unpaid berth. */
export const berthUnpaid = refusalBody(berthUnpaidProps, {
  description: 'The guild shipyard does no business until the berth fee is paid (code berth_fee_unpaid; POST /game/dock/berth).',
  codes: [BERTH_UNPAID_CODE]
});

export const shipAttributes = { $ref: 'ShipAttributes#', description: "The ship's attributes as they now stand; the engine adopts them from the token." };
export const token = { type: 'string', description: "The session token re-signed with the ship's new attributes; use it from now on." };

// --- GET /game/captain -----------------------------------------------------------------------------------------------

export const captainResponses = {
  200: { ...object({ captain: { $ref: 'CaptainView#' } }, { required: ['captain'] }), description: "The pilot's captain, created at Level 1 on first use." },
  ...standardErrors({ validated: false })
};

// --- POST /game/captain/trait ----------------------------------------------------------------------------------------

export const traitResponses = {
  200: {
    ...object({
      captain: { $ref: 'CaptainView#' },
      ship_attributes: shipAttributes,
      token
    }, { required: ['captain', 'ship_attributes', 'token'] }),
    description: 'The trait is unlocked and a trait point spent; the token carries the attributes it changes.'
  },
  ...standardErrors({ validated: true }),
  400: refusalBody({
    requiredPointsInBranch: { type: 'integer', description: "Points the trait's branch must already hold (prerequisite_not_met)." },
    currentPoints: { type: 'integer', description: 'Points the captain has in that branch (prerequisite_not_met).' }
  }, {
    description: "The request failed validation (code FST_ERR_VALIDATION), or not enough points are spent in the trait's branch (error prerequisite_not_met).",
    errors: ['prerequisite_not_met'],
    codes: ['FST_ERR_VALIDATION']
  }),
  402: berthUnpaid,
  403: dockedForbidden(),
  409: refusalBody({
    traitPointsAvailable: { type: 'integer', description: 'Present with no_trait_points.' }
  }, {
    description: 'The trait is already unlocked (trait_already_unlocked) or no trait point is available (no_trait_points).',
    errors: ['trait_already_unlocked', 'no_trait_points']
  }),
  503: claimKeyUnavailable
};

// --- POST /game/captain/rest -----------------------------------------------------------------------------------------

const restEffect = object({
  crewId: string,
  moraleBefore: integer,
  ...shoreContactsProperties,
  fatigueIntervals: { type: 'number', description: 'Fatigue the leg since the last leave cost this member, in five-point morale losses.' },
  stipendCredits: { type: 'integer', description: 'Only when a flight stipend came due for the member.' },
  stipendPaid: { type: 'boolean', description: 'Only with stipendCredits: whether it was paid.' },
  resignationPending: { type: 'boolean', description: 'Only for a member at morale 0 who is waiting to resign.' },
  rescueCredits: { type: 'integer', description: 'Only when arrears were paid to keep a resigned member.' },
  morale: { type: 'integer', description: "The member's morale after the docking was recorded." },
  departed: { type: 'boolean', description: 'Only true: the member resigned and left.' }
}, { required: ['crewId', 'moraleBefore', 'fatigueIntervals', 'morale'] });

export const restResponses = {
  200: {
    ...object({
      cost_credits: { type: 'integer', description: "The price of the stay, set by the dock's wealth and class (half at a moon or planet outpost)." },
      credits: { type: 'integer', description: 'The balance after the charge.' },
      rested_at_ms: { type: 'integer', description: 'Unix time in milliseconds of the stay.' },
      next_rest_at_ms: { type: 'integer', description: 'Unix time in milliseconds before which the inn at this dock sells no further stay.' },
      crew_morale: array(object({
        crewId: string,
        crewClass: string,
        moraleBefore: integer,
        morale: integer,
        moraleBand: enumOf(MORALE_BANDS),
        moraleGain: integer
      }, { required: ['crewId', 'crewClass', 'moraleBefore', 'morale', 'moraleBand', 'moraleGain'] }),
      { description: 'What the stay did for each working crew member aboard (a resigned member, at morale 0, and one customs hold are not listed).' }),
      crew: array({ $ref: 'CaptainCrewMember#' }, { description: 'The crew aboard after the stay.' }),
      docking: {
        ...object({
          applied: { type: 'boolean', description: "Whether the receipt's docking was recorded now (false when the ship has already settled a later or the same dock)." },
          flightMs: { type: 'integer', description: 'The flight time counted since the last leave.' },
          receiptGapMs: { type: 'integer' },
          recovery: { type: 'boolean', description: 'Whether the docking itself gave the crew shore leave.' },
          ...leaveFields,
          effects: array(restEffect, { description: 'What recording the docking did to each crew member.' }),
          departed: array(string, { description: 'The ids of the crew who resigned and left.' })
        }, { required: ['applied'] }),
        description: "How the receipt's docking was recorded before the stay; when it was not recorded, only applied and nextLeaveAtMs are present. nextLeaveAtMs counts the stay itself."
      },
      ship_attributes: shipAttributes,
      token
    }, { required: ['cost_credits', 'credits', 'rested_at_ms', 'next_rest_at_ms', 'crew_morale', 'crew', 'docking', 'ship_attributes', 'token'] }),
    description: "The captain paid for a night at the dock's inn and the crew took shore leave."
  },
  ...standardErrors({ validated: true }),
  402: refusalBody({
    ...berthUnpaidProps,
    cost_credits: { type: 'integer', description: 'The price of the stay (insufficient_credits).' },
    credits: { type: 'integer', description: "The pilot's balance (insufficient_credits)." }
  }, {
    description: "The balance does not cover the stay (error insufficient_credits; nothing is charged or changed), or the guild shipyard's berth fee is unpaid (code berth_fee_unpaid).",
    errors: ['insufficient_credits'],
    codes: [BERTH_UNPAID_CODE]
  }),
  403: dockedForbidden(),
  409: refusalBody({
    next_rest_at_ms: { type: 'integer', description: 'Unix time in milliseconds the next stay at this dock is sold from.' },
    retry_after_ms: { type: 'integer', description: 'Milliseconds from now until then.' }
  }, {
    description: 'The crew stayed the night at this dock too recently (error rest_cooldown); nothing is charged or changed.',
    errors: ['rest_cooldown']
  }),
  503: claimKeyUnavailable
};

