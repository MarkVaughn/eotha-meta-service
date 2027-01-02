import { MORALE_BANDS } from '../config/crew-morale.js';
import {
  BERTH_UNPAID_CODE, STATION_LOCKOUT_CODE, array, berthUnpaidProps, boolean, dictionary, enumOf, errorBody, integer, nullable, number,
  object, shoreContactsProperties, stationLockoutProps, string
} from './shared.js';

// What the answers of several route groups share (see src/schemas/shared.js for the rules), and the refusal helpers of
// the routes that pass the docked gate (src/lib/docked-gate.js).
//
// An object that is read back from a stored JSON document (a cargo lot, a mission offer, a settlement summary) is left
// open (additionalProperties: true), so that a row an older version of the service wrote is answered as it is stored.
// tests/schema-conformance.js still holds such an object to the properties listed.

export const tokenProperty = Object.freeze({ type: 'string', description: 'The session token re-signed with what changed; use it from now on.' });

/** A pilot's standings by faction id (src/lib/reputation.js standingsOf): only the factions the pilot has a row with. */
export const standings = Object.freeze(dictionary(integer, { description: 'The pilot\'s standing by faction id.' }));

/** One lot of the hold, as stored (src/lib/cargo.js toStoredLots). */
export const CargoLot = {
  $id: 'CargoLot',
  ...object({
    resource_type: string,
    units_milli: { type: 'integer', description: 'Thousandths of a cubic metre.' },
    grade: integer,
    purity_bp: { type: 'integer', description: 'Purity in basis points.' },
    origin_system_h3: { type: 'string', description: 'The system the ore was mined in; absent when unknown.' },
    origin_faction_id: { type: 'string', description: 'Absent when unknown.' },
    customs_status: { type: 'string', description: 'Absent for cargo customs have no interest in.' }
  }, { required: ['resource_type', 'units_milli', 'grade'], additionalProperties: true })
};
export const lots = Object.freeze(array({ $ref: 'CargoLot#' }));

/** The stored hold (src/lib/cargo.js holdView). */
export const CargoHold = {
  $id: 'CargoHold',
  ...object({
    lease_id: nullable({ type: 'string', description: 'The current cargo lease; null before the first.' }),
    generation: { type: 'integer', description: 'The number of the lease; 0 before the first.' },
    lots,
    used_m3: number
  }, { required: ['lease_id', 'generation', 'lots', 'used_m3'], description: 'The pilot\'s stored hold.' })
};

/** The `factions` claim the session token carries (src/lib/reputation.js factionsClaim). */
export const FactionsClaim = {
  $id: 'FactionsClaim',
  ...object({
    alpha: integer,
    beta: integer,
    gamma: integer,
    active_colors: nullable({ type: 'string', description: 'The faction whose colors the pilot flies.' }),
    mining_permits: dictionary(integer, { description: 'By system H3 cell, the Unix time in milliseconds a running permit ends.' }),
    active_lockouts: array(string, { description: 'The stations that have locked the pilot out.' }),
    customs_flagged_until_ms: { type: 'integer', description: '0 when customs are not looking for the pilot.' },
    customs_flagged_faction_id: { type: 'string', description: 'Present while one faction\'s citation is running.' }
  }, {
    required: ['alpha', 'beta', 'gamma', 'active_colors', 'mining_permits', 'active_lockouts', 'customs_flagged_until_ms'],
    description: 'The pilot\'s standings, colors, permits, lockouts and citation, as the session token now carries them.'
  })
};
export const factionsRef = Object.freeze({ $ref: 'FactionsClaim#' });

/** One crew member's cut of a payout (src/lib/crew.js deductCrewRevenueShare). */
export const CrewPayout = {
  $id: 'CrewPayout',
  ...object({
    crewId: string,
    name: string,
    crewClass: string,
    wageShareBp: { type: 'integer', description: 'The member\'s wage share in basis points.' },
    shareCredits: { type: 'integer', description: 'What the member took; 0 when the pay was deferred.' },
    deferredCredits: { type: 'integer', description: 'Present when the pay was deferred: what the member is owed.' }
  }, { required: ['crewId', 'name', 'crewClass', 'wageShareBp', 'shareCredits'], additionalProperties: true })
};
export const crewPayouts = Object.freeze(array({ $ref: 'CrewPayout#' }));

/** How a payout split between the pilot and the crew. */
export const payoutFields = Object.freeze({
  grossCredits: { type: 'integer', description: 'The payout before the crew\'s share.' },
  crewShareCredits: integer,
  netCredits: { type: 'integer', description: 'What the pilot was credited.' },
  crewPayouts,
  deferredCrewShareCredits: { type: 'integer', description: 'Present when the crew\'s pay was deferred: the total now owed.' }
});

/** What src/lib/captain.js awardCaptainXp returns. */
export const captainAwardFields = Object.freeze({
  xpGained: { type: 'integer', description: 'Captain XP this awarded.' },
  currentLevel: integer,
  traitPointsAvailable: integer
});

/**
 * What something did to one crew member. Which fields are present depends on what happened (a mission or sale
 * settlement, a covert acceptance, an abandon, a capture, a fight).
 */
export const CrewEffect = {
  $id: 'CrewEffect',
  ...object({
    crewId: string,
    crewClass: string,
    moraleBefore: integer,
    morale: integer,
    moraleBand: enumOf(Object.values(MORALE_BANDS)),
    moraleLoss: integer,
    ...shoreContactsProperties,
    utilized: { type: 'boolean', description: 'Whether the settlement used the member\'s class.' },
    unutilizedStreak: integer,
    seniorityXpGained: integer,
    partisanMoraleDelta: { type: 'integer', description: 'The morale the standing changes moved, by the member\'s loyalties.' },
    quirkEffects: array(object({
      quirk: string,
      effect: string,
      moraleLoss: { type: 'integer', description: 'The raw amount, before the captain\'s upgrades and the member\'s quirk scale it.' },
      moraleGain: integer
    }, { required: ['quirk', 'effect'], additionalProperties: true })),
    berthFriction: object({
      averageTension: number,
      moraleLoss: { type: 'integer', description: 'The raw amount, before the captain\'s upgrades and the member\'s quirk scale it.' },
      mitigated: boolean
    }, { additionalProperties: true }),
    berthCohesion: object({ averageTension: number, moraleGain: integer }, { additionalProperties: true }),
    deferredCredits: integer,
    unpaidArrearsCredits: integer,
    trauma: object({ type: string, until: { type: 'string', description: 'ISO 8601.' } }, { additionalProperties: true }),
    moraleShock: { type: 'integer', description: 'The morale a defeat took.' },
    civilianAttackLoss: integer
  }, { required: ['crewId'], additionalProperties: true })
};
export const crewEffects = Object.freeze(array({ $ref: 'CrewEffect#' }));

/** The crew fields docking adds to a mission answer (the CrewDocking of src/schemas/crew.js). */
export const dockedCrewFields = Object.freeze({
  docking: { $ref: 'CrewDocking#', description: 'Present only when the receipt was a new dock the crew were credited with.' },
  departed_crew: array(string, { description: 'Present only when members resigned and left: their ids.' })
});

export const schemas = [CargoLot, CargoHold, FactionsClaim, CrewPayout, CrewEffect];

// --- Refusals ----------------------------------------------------------------------------------------------------------

/** A cargo record the fencing rule refuses (src/lib/cargo.js CARGO_REFUSALS). */
export const CARGO_CODES = Object.freeze(['cargo_lease_unknown', 'cargo_superseded']);

/** A hail receipt that does not prove what was asked (src/lib/hail-receipt.js). */
export const HAIL_REFUSAL_CODES = Object.freeze(['hail_receipt_invalid', 'hail_receipt_wrong_intent', 'hail_receipt_expired']);

/** The `codes` of a refusal by the validator, for a status that also has refusals of its own. */
export const VALIDATION_CODE = 'FST_ERR_VALIDATION';

/** A refusal with an ApiError body: `codes` lists the `code` values it can carry, `extra` the other fields. */
export const refused = (description, codes, extra = {}) => errorBody(extra, { description, ...(codes && { codes }) });

/** 403 of a docked service: `codes` of the route's own, and a station lockout or guild ban. */
export const gateForbidden = (description, codes, extra = {}) =>
  refused(`${description} Or the station, or the guild whose dock it is (the mercenary guild, or a casino\'s house), has locked the pilot out (code station_locked_out).`,
    [...codes, STATION_LOCKOUT_CODE], { ...extra, ...stationLockoutProps });

/** 402 of a docked service: `codes` of the route's own, and the unpaid fee of a guild shipyard's berth or a casino's docking. */
export const gatePayment = (description = '', codes = [], extra = {}) =>
  refused(`${description} A guild shipyard or a casino ringworld does no business until its berth is paid (code berth_fee_unpaid).`.trim(),
    [...codes, BERTH_UNPAID_CODE], { ...extra, ...berthUnpaidProps });
