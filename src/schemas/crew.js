import { CREW_CLASS_IDS, CREW_STATUS, ENGINEER_JURY_RIG_TYPES, LEAVE_REFUSALS, RANKS } from '../config/crew.js';
import { MORALE_BANDS } from '../config/crew-morale.js';
import { CREW_GENDERS } from '../config/crew-names.js';
import { UNAVAILABLE } from '../lib/crew.js';
import {
  BERTH_UNPAID_CODE, SECURITY, STATION_LOCKOUT_CODE, array, berthUnpaidProps, boolean, claimKeyUnavailable, enumOf, errorBody, integer,
  nullable, number, object, standardErrors, stationLockoutProps, string
} from './shared.js';

// Answer schemas of the crew routes (src/routes/game/crew.js; see src/schemas/shared.js for the rules).
//
// The crew routes answer a refusal as { error: <code>, message, ...details }: the code is in `error`, not in `code`
// (only the docked gate's refusals, the validator's and the standard ones carry a `code`). Each status below lists the codes
// its `error` can hold.

const CREW_MORALE_BANDS = Object.values(MORALE_BANDS);

const CrewQuirk = {
  $id: 'CrewQuirk',
  ...object({
    id: { type: 'string', description: 'Q01 to Q20.' },
    key: { type: 'string', description: 'For example GOOD_NATURED.' },
    name: string,
    category: enumOf(['POSITIVE', 'NEGATIVE', 'CORE', 'FACTION']),
    summary: { type: 'string', description: 'The whole design effect, in words.' },
    modifiers: object({
      wageShareBp: { type: 'integer', description: 'Added to the rank\'s wage share, in basis points.' },
      signingBonusPct: { type: 'integer', description: 'Percent change of the signing bonus.' },
      startingMorale: { type: 'integer', description: 'Added to the starting morale.' },
      classModifier: { type: 'number', description: 'Sum of the quirk\'s additive terms on the class modifiers.' },
      luck: { type: 'integer', description: 'Points the quirk moves luck by on a planetary expedition.' }
    }, { required: ['wageShareBp', 'signingBonusPct', 'startingMorale', 'classModifier', 'luck'], description: 'The numbers enforced today.' })
  }, { required: ['id', 'key', 'name', 'category', 'summary', 'modifiers'], description: 'A crew quirk in full.' })
};

const CrewClassEffect = {
  $id: 'CrewClassEffect',
  ...object({
    attribute: { type: 'string', description: 'The ship attribute (or crew perk, or jury_rig_slots) the class and rank change.' },
    kind: enumOf(['add', 'pct'], { description: '`add` adds `value`; `pct` changes the attribute by that fraction (before the morale multiplier).' }),
    value: number
  }, { required: ['attribute', 'kind', 'value'], description: 'One effect of a crew class at a rank.' })
};

const loyalty = object({
  alpha: { type: 'integer', description: '0 to 100; 50 is neutral.' },
  beta: integer,
  gamma: integer
}, { required: ['alpha', 'beta', 'gamma'], description: 'Loyalty to each great faction.' });

const crewClassField = enumOf(CREW_CLASS_IDS);
const rankField = enumOf(RANKS);
const moraleBandField = enumOf(CREW_MORALE_BANDS);

/** A crew member as the client shows one (src/lib/crew.js crewMemberView). */
export const CrewMember = {
  $id: 'CrewMember',
  ...object({
    id: string,
    name: string,
    gender: enumOf(CREW_GENDERS, { description: 'Absent on a member hired before genders were stored.' }),
    crewClass: crewClassField,
    className: { type: 'string', description: 'The class\'s display name.' },
    rank: rankField,
    quirk: { $ref: 'CrewQuirk#' },
    status: enumOf(Object.values(CREW_STATUS)),
    morale: { type: 'integer', description: 'The stored morale, 0 (resigned) to 100.' },
    moraleBand: { ...moraleBandField, description: 'The band of the morale the member acts at (shifted by flown colors).' },
    moraleMult: { type: 'number', description: 'The multiplier the class modifiers are scaled by; 0 while detained or Mutinous.' },
    effectiveMorale: { type: 'integer', description: 'Present only while the colors the pilot flies shift this member\'s morale.' },
    colors: object({
      factionId: string,
      moraleShift: integer
    }, { required: ['factionId', 'moraleShift'], description: 'Present with effectiveMorale: the colors flown and the shift they give.' }),
    loyalty,
    luck: { type: 'integer', description: 'Base luck, 1 to 100.' },
    seniorityXp: integer,
    unutilizedStreak: integer,
    unpaidArrearsCredits: integer,
    pendingStipendCredits: integer,
    detained: { type: 'boolean', description: 'Present (true) while customs hold the member.' },
    detainedUntil: { type: 'string', description: 'ISO 8601; present with detained.' },
    traumaUntil: nullable({ type: 'string', description: 'ISO 8601 end of an expedition trauma; null when not traumatized.' }),
    traumaType: nullable({ type: 'string', description: 'For example CONCUSSION; null when not traumatized.' }),
    juryRig: object({
      selectedComponentTypes: array({ type: 'string', enum: [...ENGINEER_JURY_RIG_TYPES] }),
      slots: { type: 'integer', description: 'How many components the Engineer may overdrive at its rank.' },
      active: { type: 'boolean', description: 'Whether the overdrive is in force now.' }
    }, { required: ['selectedComponentTypes', 'slots', 'active'], description: 'Present for an Engineer only.' }),
    promotion: nullable(object({
      toRank: rankField,
      requiredXp: { type: 'integer', description: 'The Seniority XP the next rank asks.' },
      feeCredits: { type: 'integer', description: 'The training fee.' }
    }, { required: ['toRank', 'requiredXp', 'feeCredits'], description: 'The terms of the next rank; null for a Master.' })),
    capabilities: array(object({
      capability: string,
      rank: { ...rankField, description: 'The rank that unlocks it.' },
      unlocked: boolean,
      active: { type: 'boolean', description: 'Unlocked and the morale is Nominal or better.' }
    }, { required: ['capability', 'rank', 'unlocked', 'active'] }), { description: 'The unique capabilities of the class.' }),
    homeFactionId: string,
    hiredAtStationId: string,
    hiredAt: { type: 'string', description: 'ISO 8601.' },
    effects: array({ $ref: 'CrewClassEffect#' }),
    baseWageShareBp: { type: 'integer', description: 'The rank\'s wage share, in basis points.' },
    effectiveWageShareBp: { type: 'integer', description: 'After the quirk and the captain\'s traits.' }
  }, {
    required: [
      'id', 'name', 'crewClass', 'className', 'rank', 'quirk', 'status', 'morale', 'moraleBand', 'moraleMult', 'loyalty', 'luck',
      'seniorityXp', 'unutilizedStreak', 'unpaidArrearsCredits', 'pendingStipendCredits', 'traumaUntil', 'traumaType', 'promotion',
      'capabilities', 'homeFactionId', 'hiredAtStationId', 'hiredAt', 'effects', 'baseWageShareBp', 'effectiveWageShareBp'
    ],
    description: 'A crew member of the pilot\'s roster.'
  })
};

/** The mess hall of the crew aboard (src/config/crew.js berthView). */
export const CrewBerth = {
  $id: 'CrewBerth',
  ...object({
    crewCount: { type: 'integer', description: 'The crew aboard that count, those customs hold excluded.' },
    state: enumOf(['FRICTION', 'COHESION', 'NEUTRAL']),
    moraleHit: { type: 'integer', description: 'Morale each working member loses per completed mission (FRICTION).' },
    moraleRecovery: { type: 'integer', description: 'Morale each gains per completed mission (COHESION).' },
    clandestineBonus: { type: 'number', description: 'The share added to a clean covert bonus (COHESION).' },
    chefOrDoctorAboard: boolean,
    averageTension: nullable({ type: 'number', description: 'The mean tension over every pair aboard, to one decimal; null with fewer than two aboard.' })
  }, {
    required: ['crewCount', 'state', 'moraleHit', 'moraleRecovery', 'clandestineBonus', 'chefOrDoctorAboard', 'averageTension'],
    description: 'The roster\'s berth tension and what it does per mission.'
  })
};

/** When the dock next gives free leave and why this one gave none, on every docking answer. */
export const leaveFields = {
  nextLeaveAtMs: { type: 'integer', description: 'The earliest Unix time in milliseconds at which a new docking at this dock gives free shore leave again: the last leave there plus the cooldown. Absent when no leave is on record there.' },
  leaveRefused: enumOf(Object.values(LEAVE_REFUSALS), { description: 'Why no free leave was given, absent when it was: this docking (or a later one) was already recorded (same_docking), or the dock\'s cooldown is still running (cooldown).' })
};

/** What recordCrewDock did (src/lib/crew-docking.js). */
export const CrewDocking = {
  $id: 'CrewDocking',
  ...object({
    applied: { type: 'boolean', description: 'False when the receipt was no new dock: only nextLeaveAtMs and leaveRefused are present then.' },
    flightMs: { type: 'integer', description: 'The flight time counted for the leg, at most two hours.' },
    receiptGapMs: { type: 'integer', description: 'The time since the leg began.' },
    recovery: { type: 'boolean', description: 'Whether the dock gave the crew shore-leave recovery.' },
    ...leaveFields,
    effects: array(object({
      crewId: string,
      moraleBefore: integer,
      fatigueIntervals: { type: 'integer', description: 'The fatigue intervals of 5 morale this leg cost.' },
      stipendCredits: { type: 'integer', description: 'The flight stipend due.' },
      stipendPaid: { type: 'boolean', description: 'Whether it was paid; when not, it went into arrears.' },
      resignationPending: { type: 'boolean', description: 'The member is at 0 morale and awaits explicit shore leave.' },
      rescueCredits: { type: 'integer', description: 'The arrears a resigned member was rescued for (twice back pay).' },
      morale: { type: 'integer', description: 'The morale after the dock.' },
      departed: { type: 'boolean', description: 'True when the member resigned and left the roster.' }
    }, { required: ['crewId', 'moraleBefore', 'fatigueIntervals', 'morale'] }), { description: 'Each member the dock touched, aboard or on standby; one customs hold is not listed.' }),
    departed: array(string, { description: 'The ids of the members who resigned and left.' })
  }, { required: ['applied'], description: 'What docking did to the crew; nextLeaveAtMs and leaveRefused may be present either way, the other fields when applied is true.' })
};

const CrewMoraleEffect = {
  $id: 'CrewMoraleEffect',
  ...object({
    crewId: string,
    crewClass: crewClassField,
    moraleBefore: integer,
    morale: integer,
    moraleBand: moraleBandField,
    moraleLoss: integer
  }, { required: ['crewId', 'crewClass', 'moraleBefore', 'morale', 'moraleBand', 'moraleLoss'], description: 'The morale a member lost when a crew member left while the pilot held a mission.' })
};

const CrewUnavailableReason = {
  $id: 'CrewUnavailableReason',
  ...object({
    code: enumOf(Object.values(UNAVAILABLE)),
    label: { type: 'string', description: 'A sentence for the player.' },
    crewClass: { type: 'string', description: 'CLASS_ALREADY_ACTIVE: the class already aboard.' },
    maxCrew: { type: 'integer', description: 'HULL_CREW_CAP_REACHED: the hull\'s crew limit.' },
    activeCrew: { type: 'integer', description: 'HULL_CREW_CAP_REACHED: the crew aboard.' },
    freeBerths: { type: 'integer', description: 'INSUFFICIENT_FREE_BERTHS: always 0.' },
    factionId: { type: 'string', description: 'INSUFFICIENT_FACTION_REP: the station\'s governing faction.' },
    requiredScore: { type: 'integer', description: 'INSUFFICIENT_FACTION_REP: the standing the rank asks.' },
    currentScore: { type: 'integer', description: 'INSUFFICIENT_FACTION_REP: the pilot\'s standing.' },
    requiredCredits: { type: 'integer', description: 'INSUFFICIENT_CREDITS: the signing bonus.' },
    currentCredits: { type: 'integer', description: 'INSUFFICIENT_CREDITS: the pilot\'s balance.' }
  }, { required: ['code', 'label'], description: 'One reason a crew member cannot be hired or taken aboard; the fields after label are those of its code.' })
};

const CrewCandidate = {
  $id: 'CrewCandidate',
  ...object({
    slotIndex: { type: 'integer', description: '0 to 3; slot 3 is the hub specialist.' },
    candidateId: { type: 'string', description: 'What POST /game/crew/hire takes.' },
    locationId: { type: 'string', description: 'The room of the station the candidate stands in.' },
    placementContext: { type: 'string', description: 'What the candidate is doing there.' },
    joinReasonSeed: { type: 'string', description: 'A hex seed the client derives the candidate\'s story from.' },
    name: string,
    gender: enumOf(CREW_GENDERS, { description: 'The gender the name fits; a hire keeps it.' }),
    crewClass: crewClassField,
    rank: rankField,
    homeFactionId: string,
    loyalty,
    luck: integer,
    quirk: { $ref: 'CrewQuirk#' },
    effects: array({ $ref: 'CrewClassEffect#' }),
    baseWageShareBp: integer,
    effectiveWageShareBp: integer,
    signingBonusCredits: { type: 'integer', description: 'The up-front cost of hiring.' },
    hireable: { type: 'boolean', description: 'True when unavailableReasons is empty.' },
    unavailableReasons: array({ $ref: 'CrewUnavailableReason#' }, { description: 'Why this pilot cannot hire the candidate now, most basic first.' })
  }, {
    required: [
      'slotIndex', 'candidateId', 'name', 'gender', 'crewClass', 'rank', 'homeFactionId', 'loyalty', 'luck', 'quirk', 'effects', 'baseWageShareBp',
      'effectiveWageShareBp', 'signingBonusCredits', 'hireable', 'unavailableReasons'
    ],
    description: 'A candidate on the station\'s board.'
  })
};

export const schemas = [CrewQuirk, CrewClassEffect, CrewMember, CrewBerth, CrewDocking, CrewMoraleEffect, CrewUnavailableReason, CrewCandidate];

// --- Answers -----------------------------------------------------------------------------------------------------------

const ref = (id, description) => ({ $ref: `${id}#`, ...(description && { description }) });
const crewRef = { $ref: 'CrewMember#' };
const shipAttributesRef = { $ref: 'ShipAttributes#' };
const tokenProperty = { type: 'string', description: 'The session token re-signed with the ship\'s new attributes; use it from now on.' };
const creditsProperty = { type: 'integer', description: 'The balance after the change.' };

// What respondWithShip adds to every answer that changes the crew.
const shipFields = {
  berth: ref('CrewBerth'),
  ship_attributes: shipAttributesRef,
  token: tokenProperty
};
const shipRequired = ['berth', 'ship_attributes', 'token'];
const dockingProperty = (always) => ({
  ...ref('CrewDocking'),
  description: always ? 'What the docking did to the crew.' : 'Present only when the receipt was a new dock the crew were credited with (applied is true).'
});

const answer = (properties, required, description) => ({
  ...object({ ...properties, ...shipFields }, { required: [...required, ...shipRequired] }),
  description
});

const codesText = (codes) => codes.join(', ');
/** The `error` of a crew refusal: the code itself. */
const errorField = (codes) => ({ type: 'string', description: `The refusal code: ${codesText(codes)}.` });

const RECEIPT_ERRORS = ['docked_receipt_required', 'docked_receipt_invalid', 'docked_receipt_wrong_station'];
const gateText = ' Other refusals are the docked gate\'s (their body carries a code).';

/** 403: the receipt refusals, the station or guild lockout and the route's own. */
const forbidden = (ownCodes = [], extra = {}, ownText = '') => errorBody({
  error: { type: 'string', description: `The refusal code (${codesText([...RECEIPT_ERRORS, ...ownCodes])}), or a sentence for a station lockout (code station_locked_out).` },
  code: { type: 'string', enum: [STATION_LOCKOUT_CODE], description: 'station_locked_out: a station lockout or a guild ban refused the pilot. Absent on the other refusals, whose code is in error.' },
  ...extra,
  ...stationLockoutProps
}, {
  description: 'The docked receipt is missing or expired (docked_receipt_required), not this pilot\'s or badly signed (docked_receipt_invalid) or for another station than stationId (docked_receipt_wrong_station); or the station or the mercenary guild has locked the pilot out (code station_locked_out)' +
    (ownText ? `; or ${ownText}` : '') + '.'
});

/** 402: the route's own insufficient credits, if any, and the guild shipyard's unpaid berth fee. */
const paymentRequired = (ownCodes = [], extra = {}) => errorBody({
  error: { type: 'string', description: `${ownCodes.length > 0 ? `The refusal code (${codesText(ownCodes)}), or a` : 'A'} sentence for an unpaid berth fee (code berth_fee_unpaid).` },
  code: { type: 'string', enum: [BERTH_UNPAID_CODE], description: 'berth_fee_unpaid: the guild shipyard\'s berth fee is unpaid. Absent on the other refusals, whose code is in error.' },
  ...extra,
  ...berthUnpaidProps
}, {
  description: (ownCodes.length > 0 ? `${codesText(ownCodes)}: the balance does not cover the cost; or the` : 'The') +
    ' guild shipyard does no business until its berth fee is paid (code berth_fee_unpaid; station_id and fee_credits are present).'
});

const ownRefusal = (codes, description, extra = {}) => errorBody({ error: errorField(codes), ...extra }, { description });

const requiredCredits = { requiredCredits: { type: 'integer', description: 'What the service costs.' } };
const crewNotFound = ownRefusal(['crew_not_found'], 'No such crew member on the pilot\'s roster.');
const detainedUntil = { detainedUntil: { type: 'string', description: 'ISO 8601: when customs\' hold ends (crew_detained).' } };

const reasonFields = {
  label: { type: 'string', description: 'A sentence for the player: the primary reason.' },
  unavailableReasons: array(ref('CrewUnavailableReason'), { description: 'Every reason the crew member cannot be hired or taken aboard now, in the board\'s order.' })
};
const capFields = {
  maxCrew: { type: 'integer', description: 'hull_crew_cap_reached: the hull\'s crew limit.' },
  activeCrew: { type: 'integer', description: 'hull_crew_cap_reached: the crew aboard.' },
  freeBerths: { type: 'integer', description: 'insufficient_free_berths: always 0.' }
};
const boardingBad = errorBody({ error: errorField(['hull_crew_cap_reached', 'insufficient_free_berths']), ...reasonFields, ...capFields }, {
  description: 'The request failed validation (code FST_ERR_VALIDATION), or the hull cannot take more active crew (error hull_crew_cap_reached) or no life support berth is free (error insufficient_free_berths).',
  codes: ['FST_ERR_VALIDATION']
});
const classActive = ownRefusal(['class_already_active'], 'A crew member of that class is already aboard.', {
  crewClass: { type: 'string' }, ...reasonFields
});

/** The refusals of the routes that pass the docked receipt and the claim key: 400 validation, 401, 402, 403, 429, 500, 503. */
const dockedErrors = ({ forbid, pay, ...own } = {}) => ({
  ...standardErrors({ validated: true }),
  402: pay ?? paymentRequired(),
  403: forbid ?? forbidden(),
  ...own,
  503: claimKeyUnavailable
});

export const listResponses = {
  200: {
    ...object({
      active: array(crewRef, { description: 'The crew aboard the active ship, in the order they were hired; morale shifted by flown colors is shown.' }),
      standby: array(crewRef, { description: 'The crew on Harbor Standby.' }),
      berth: ref('CrewBerth'),
      limits: object({
        hullTier: integer,
        activeCrew: integer,
        maxActiveCrew: { type: 'integer', description: 'The most active crew the hull carries.' },
        passengerCapacity: { type: 'integer', description: 'Life support berths, shared by crew and passengers.' },
        passengersAboard: integer,
        freeBerths: integer,
        maxStandbyCrew: integer,
        standbyTransferFeeCredits: integer
      }, { required: ['hullTier', 'activeCrew', 'maxActiveCrew', 'passengerCapacity', 'passengersAboard', 'freeBerths', 'maxStandbyCrew', 'standbyTransferFeeCredits'], description: 'The limits the crew lounge shows.' })
    }, { required: ['active', 'standby', 'berth', 'limits'] }),
    description: 'The pilot\'s roster and the limits of the lounge.'
  },
  ...standardErrors({ validated: false })
};

export const boardResponses = {
  200: {
    ...object({
      stationId: string,
      stationFactionId: nullable({ type: 'string', description: 'The faction governing the station (alpha, beta or gamma); null at an independent station.' }),
      window: object({
        startsAt: { type: 'string', description: 'ISO 8601.' },
        expiresAt: { type: 'string', description: 'ISO 8601: the board changes at this time.' }
      }, { required: ['startsAt', 'expiresAt'], description: 'The 30-minute window the board is valid for.' }),
      candidates: array(ref('CrewCandidate'), { description: 'Up to four; one already on the pilot\'s roster is left out.' }),
      credits: { type: 'integer', description: 'The pilot\'s balance.' }
    }, { required: ['stationId', 'stationFactionId', 'window', 'candidates', 'credits'] }),
    description: 'The station\'s candidates this window, each with whether this pilot can hire them.'
  },
  ...dockedErrors()
};

export const hireResponses = {
  200: answer({
    crew: { ...crewRef, description: 'The new crew member.' },
    credits: creditsProperty,
    docking: dockingProperty(false)
  }, ['crew', 'credits'], 'The signing bonus is paid and the candidate is aboard.'),
  ...dockedErrors({
    400: boardingBad,
    402: paymentRequired(['insufficient_credits'], {
      ...requiredCredits,
      currentCredits: { type: 'integer', description: 'The pilot\'s balance (when the board\'s check refused).' },
      ...reasonFields
    }),
    403: forbidden(['insufficient_faction_rep'], {
      factionId: { type: 'string', description: 'insufficient_faction_rep: the station\'s governing faction.' },
      requiredScore: { type: 'integer', description: 'insufficient_faction_rep: the standing the rank asks.' },
      currentScore: { type: 'integer', description: 'insufficient_faction_rep: the pilot\'s standing.' },
      ...reasonFields
    }, 'the pilot\'s standing with the station\'s governing faction is below what the candidate\'s rank asks (insufficient_faction_rep)'),
    404: ownRefusal(['candidate_not_found'], 'The station is not offering that candidate (its board may have refreshed).'),
    409: ownRefusal(['candidate_already_hired', 'class_already_active'], 'The candidate is already on the roster, or a crew member of that class is already aboard.', {
      crewClass: { type: 'string', description: 'class_already_active: the class.' },
      ...reasonFields
    })
  })
};

export const dismissResponses = {
  200: answer({
    dismissed: { type: 'string', description: 'The id of the crew member who left.' },
    crew_morale: array(ref('CrewMoraleEffect'), { description: 'Present only when the pilot held a mission: the morale the crew aboard lost.' })
  }, ['dismissed'], 'The crew member is gone for good; the signing bonus is not refunded.'),
  ...dockedErrors({
    404: crewNotFound,
    409: ownRefusal(['crew_detained'], 'Customs are holding the crew member.', detainedUntil)
  })
};

export const standbyResponses = {
  200: answer({
    crew: { ...crewRef, description: 'The crew member, now on standby.' },
    credits: creditsProperty,
    feeCredits: { type: 'integer', description: 'The transfer fee charged.' },
    crew_morale: array(ref('CrewMoraleEffect'), { description: 'Present only when the pilot held a mission: the morale the crew lost.' })
  }, ['crew', 'credits', 'feeCredits'], 'The crew member is off the ship\'s berths and on Harbor Standby.'),
  ...dockedErrors({
    pay: paymentRequired(['insufficient_credits'], requiredCredits),
    404: crewNotFound,
    409: ownRefusal(['crew_not_active', 'crew_detained', 'standby_full'], 'The crew member is not aboard, customs are holding them, or Harbor Standby is full.', {
      ...detainedUntil,
      maxStandbyCrew: { type: 'integer', description: 'standby_full: how many Harbor Standby holds.' }
    })
  })
};

export const activateResponses = {
  200: answer({
    crew: { ...crewRef, description: 'The crew member, now aboard.' },
    docking: dockingProperty(false)
  }, ['crew'], 'The crew member is back aboard; there is no fee.'),
  ...dockedErrors({
    400: boardingBad,
    404: crewNotFound,
    409: ownRefusal(['crew_not_on_standby', 'crew_resigned', 'class_already_active'], 'The crew member is not on Harbor Standby, has resigned (recover them with shore leave), or a crew member of that class is already aboard.', {
      crewClass: { type: 'string', description: 'class_already_active: the class.' },
      ...reasonFields
    })
  })
};

export const juryRigResponses = {
  200: answer({
    crew: { ...crewRef, description: 'The Engineer with the selected overdrive.' },
    credits: { type: 'integer', description: 'The pilot\'s balance (nothing is charged).' },
    docking: dockingProperty(false)
  }, ['crew', 'credits'], 'The Engineer\'s overdrive is set; the next signed attributes use the selected components one tier higher.'),
  ...dockedErrors({
    404: crewNotFound,
    409: ownRefusal(
      ['crew_not_engineer', 'crew_not_active', 'jury_rig_slots_exceeded', 'COMPONENT_NOT_INSTALLED', 'jury_rig_already_max_tier'],
      'The crew member is not an Engineer or not aboard, more components were chosen than their rank allows, or a chosen component is not installed or already Tier 5.',
      {
        slots: { type: 'integer', description: 'jury_rig_slots_exceeded: how many components the rank allows.' },
        componentType: { type: 'string', description: 'COMPONENT_NOT_INSTALLED and jury_rig_already_max_tier: the component.' }
      }
    )
  })
};

export const promoteResponses = {
  200: answer({
    crew: { ...crewRef, description: 'The promoted crew member.' },
    credits: creditsProperty,
    feeCredits: { type: 'integer', description: 'The training fee charged.' }
  }, ['crew', 'credits', 'feeCredits'], 'The crew member is trained into the next rank and their wage share steps up.'),
  ...dockedErrors({
    pay: paymentRequired(['insufficient_credits'], requiredCredits),
    404: crewNotFound,
    409: ownRefusal(['station_has_no_academy', 'crew_detained', 'already_master', 'insufficient_seniority_xp', 'crew_refuses_promotion'], 'Training needs a dock with an academy and this one has none, customs are holding the crew member, or they are already a Master, have not earned enough Seniority XP, or are Mutinous and refuse training.', {
      ...detainedUntil,
      requiredXp: { type: 'integer', description: 'insufficient_seniority_xp: the XP the next rank asks.' },
      seniorityXp: { type: 'integer', description: 'insufficient_seniority_xp: the member\'s XP.' },
      morale: { type: 'integer', description: 'crew_refuses_promotion: the member\'s morale.' }
    })
  })
};

export const treatTraumaResponses = {
  200: answer({
    crew: { ...crewRef, description: 'The treated crew member: trauma cleared, morale raised to at least the nominal floor.' },
    credits: creditsProperty,
    feeCredits: { type: 'integer', description: 'The fee charged; 0 with an Adept or Master Doctor aboard.' }
  }, ['crew', 'credits', 'feeCredits'], 'The infirmary has cleared the trauma.'),
  ...dockedErrors({
    pay: paymentRequired(['insufficient_credits'], requiredCredits),
    404: crewNotFound,
    409: ownRefusal(['station_has_no_infirmary', 'crew_not_active', 'crew_detained', 'crew_not_traumatized'], 'The station has no infirmary, the crew member is not aboard, customs are holding them, or they are not suffering from trauma.', detainedUntil)
  })
};

export const shoreLeaveResponses = {
  200: answer({
    docking: dockingProperty(true),
    credits: { type: 'integer', description: 'The pilot\'s balance.' },
    crew: array(crewRef, { description: 'The crew aboard after the dock; resigned members have left or been rescued.' })
  }, ['docking', 'credits', 'crew'], 'The dock is applied to the crew (once per receipt) and the resignations it resolves are settled.'),
  ...dockedErrors()
};

export const shorePayResponses = {
  200: answer({
    cost_credits: { type: 'integer', description: 'The price: for each member who gained, 5 (Novice), 10 (Adept) or 20 (Master) credits.' },
    credits: creditsProperty,
    paid_at_ms: { type: 'integer', description: 'Unix time in milliseconds of the purchase.' },
    next_shore_pay_at_ms: { type: 'integer', description: 'Unix time in milliseconds before which this dock sells no further shore pay; it also takes a new docking.' },
    crew_morale: array(object({
      crewId: string,
      crewClass: crewClassField,
      moraleBefore: integer,
      morale: integer,
      moraleBand: moraleBandField,
      moraleGain: integer
    }, { required: ['crewId', 'crewClass', 'moraleBefore', 'morale', 'moraleBand', 'moraleGain'] }), { description: 'The members who gained, each paid for.' }),
    crew: array(crewRef, { description: 'The crew aboard after the shore pay.' }),
    docking: dockingProperty(true)
  }, ['cost_credits', 'credits', 'paid_at_ms', 'next_shore_pay_at_ms', 'crew_morale', 'crew', 'docking'], 'The crew aboard took shore pay.'),
  ...dockedErrors({
    pay: paymentRequired(['insufficient_credits'], {
      cost_credits: { type: 'integer', description: 'The price for every member who would gain (insufficient_credits).' },
      credits: { type: 'integer', description: 'The pilot\'s balance (insufficient_credits).' }
    }),
    409: ownRefusal(['shore_pay_unavailable', 'shore_pay_cooldown', 'shore_pay_not_needed'],
      'This dock sells no shore pay, the crew had it here in this docking or too recently, or no member would gain; nothing is charged or changed.', {
        next_shore_pay_at_ms: { type: 'integer', description: 'shore_pay_cooldown: Unix time in milliseconds the cooldown at this dock ends.' }
      })
  })
};

export const payArrearsResponses = {
  200: answer({
    paid: array(object({
      crewId: string,
      paidCredits: { type: 'integer', description: 'Charged for this member (twice their back pay for a resigned one).' },
      morale: { type: 'integer', description: 'The morale after the gain.' },
      moraleBand: moraleBandField
    }, { required: ['crewId', 'paidCredits', 'morale', 'moraleBand'] }), { description: 'The members whose arrears were settled.' }),
    paidCredits: { type: 'integer', description: 'The total charged.' },
    credits: creditsProperty,
    skipped: array(object({
      crewId: string,
      reason: { type: 'string', description: 'resignation_requires_new_dock' }
    }, { required: ['crewId', 'reason'] }), { description: 'Present only when resigned members were left out for want of a new docking receipt.' })
  }, ['paid', 'paidCredits', 'credits'], 'The wages owed are paid. Without crewId every crew member owed is paid; resigned members need a new docked receipt and cost twice their arrears.'),
  ...dockedErrors({
    pay: paymentRequired(['insufficient_credits'], requiredCredits),
    404: crewNotFound,
    409: ownRefusal(['no_arrears', 'resignation_requires_new_dock'], 'No crew pay is owed, or the named crew member has resigned and no new docked receipt came with the request.')
  })
};

export { SECURITY };
