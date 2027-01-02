// Combat (eotha-contracts 1.33.0): the numbers the meta-service bakes into the session token's `combat` claim. The
// engine never reads a crew class, rank, quirk or trait: it executes the orders and bonuses computed here (see
// src/lib/combat-orders.js for the claim itself). Pure data.

import { EXOTIC_WEAR_PCT } from './outfitting.js';

// The eotha.rtse.v1.CombatOrderId numbers the claim signs. They never change.
export const COMBAT_ORDER_ID = Object.freeze({
  PRECISION_VOLLEY: 1,
  EMERGENCY_SHUNT: 2,
  EVASIVE_BURN: 3,
  CLUTTER_SCREEN: 4,
  HARMONIC_BREACH: 5,
  COMBAT_TRIAGE: 6,
  GALLEY_RALLY: 7,
  ECM_JAM: 8,
  PARLEY_STANDDOWN: 9,
  DECOY_FLARE: 10,
  SECURE_HOLD: 11,
  BOARDING_COUNTER: 12,
  FIELD_DRONE_PATCH: 13
});

// The simulated time of one combat beat, which a client needs to turn a rate per second into one per round. It has to
// equal the engine's EXCHANGE_TIME_S in eotha-rtse (src/simulation/combat/mod.rs). It is not the 15 seconds a pilot has
// to decide.
export const COMBAT_BEAT_SECONDS = 4;

// What each order costs from CombatState.player_energy, given by a Novice (see orderEnergyCost), and how many beats it
// cools down for.
const order = (energyCost, cooldownBeats) => Object.freeze({ energyCost, cooldownBeats });
export const COMBAT_ORDERS = Object.freeze({
  [COMBAT_ORDER_ID.PRECISION_VOLLEY]: order(30, 2),
  [COMBAT_ORDER_ID.EMERGENCY_SHUNT]: order(35, 2),
  [COMBAT_ORDER_ID.EVASIVE_BURN]: order(25, 2),
  [COMBAT_ORDER_ID.CLUTTER_SCREEN]: order(20, 2),
  [COMBAT_ORDER_ID.HARMONIC_BREACH]: order(25, 2),
  [COMBAT_ORDER_ID.COMBAT_TRIAGE]: order(15, 2),
  [COMBAT_ORDER_ID.GALLEY_RALLY]: order(10, 3),
  [COMBAT_ORDER_ID.ECM_JAM]: order(30, 2),
  [COMBAT_ORDER_ID.PARLEY_STANDDOWN]: order(15, 3),
  [COMBAT_ORDER_ID.DECOY_FLARE]: order(30, 3),
  [COMBAT_ORDER_ID.SECURE_HOLD]: order(10, 3),
  [COMBAT_ORDER_ID.BOARDING_COUNTER]: order(20, 2),
  [COMBAT_ORDER_ID.FIELD_DRONE_PATCH]: order(25, 3)
});

// What the rank of the crew member who gives an order does to its energy cost.
export const ORDER_COST_RANK_MULT = Object.freeze({ NOVICE: 1, ADEPT: 4 / 3, MASTER: 5 / 3 });

/** The energy `orderId` costs when a crew member of `rank` gives it, whole. */
export const orderEnergyCost = (orderId, rank) => Math.round(COMBAT_ORDERS[orderId].energyCost * ORDER_COST_RANK_MULT[rank]);

// The orders each crew class grants, in the order the claim lists them. Every live class grants one; a Smuggler
// also grants a parley (as a Diplomat does). BOARDING_COUNTER and FIELD_DRONE_PATCH belong to the Security and
// Salvager classes of a later phase, which do not exist yet, so nothing grants them.
export const CLASS_ORDERS = Object.freeze({
  GUNNER: Object.freeze([COMBAT_ORDER_ID.PRECISION_VOLLEY]),
  ENGINEER: Object.freeze([COMBAT_ORDER_ID.EMERGENCY_SHUNT]),
  PILOT: Object.freeze([COMBAT_ORDER_ID.EVASIVE_BURN]),
  NAVIGATOR: Object.freeze([COMBAT_ORDER_ID.CLUTTER_SCREEN]),
  SCIENCE: Object.freeze([COMBAT_ORDER_ID.HARMONIC_BREACH]),
  DOCTOR: Object.freeze([COMBAT_ORDER_ID.COMBAT_TRIAGE]),
  CHEF: Object.freeze([COMBAT_ORDER_ID.GALLEY_RALLY]),
  COMMS_OFFICER: Object.freeze([COMBAT_ORDER_ID.ECM_JAM]),
  DIPLOMAT: Object.freeze([COMBAT_ORDER_ID.PARLEY_STANDDOWN]),
  SMUGGLER: Object.freeze([COMBAT_ORDER_ID.DECOY_FLARE, COMBAT_ORDER_ID.PARLEY_STANDDOWN]),
  QUARTERMASTER: Object.freeze([COMBAT_ORDER_ID.SECURE_HOLD])
});

// A ship with a STEALTH component of this tier or better (working: see advancedMechanicsActive) carries a decoy
// flare of its own unless a Smuggler gives a stronger one, or one as strong that carries a LOYALIST's rival bonus. A
// ship order has no crew member (`crew_id` ""), full strength and the order's Novice cost.
export const SHIP_DECOY_FLARE_MIN_STEALTH_TIER = 3;
export const SHIP_ORDER_STRENGTH_MILLI = 1000;

// Order strength: strength_milli = round(1000 x RANK x (morale band + quirk class terms)), where the band and the
// quirk terms are the member's effectiveMoraleMult (Nominal 1.00, Inspired 1.15 from 85 or a Perfectionist's 88;
// EAGER +0.10, LAZY -0.10, COOL_HEADED +0.03, AMBITIOUS +0.05 at Master, PERFECTIONIST +0.12 Inspired).
export const ORDER_RANK_MILLI = Object.freeze({ NOVICE: 750, ADEPT: 1000, MASTER: 1350 });
// What a LOYALIST adds to that sum while fighting its home faction's rival (the order's `bonus_faction`).
export const LOYALIST_RIVAL_STRENGTH_BONUS = 0.15;

// An order a FLAKY member carries while its morale is below this succeeds this often, in basis points; every
// other order always does (FULL_RELIABILITY_BP). The engine decides when it rolls for it.
export const FLAKY_RELIABILITY_MORALE = 85;
export const FLAKY_RELIABILITY_BP = 8500;
export const FULL_RELIABILITY_BP = 10_000;

// How much harder each crew member is to hurt in a fight (CombatOutcomeClaim.injured_crew_ids), in basis points
// taken off its weight when the engine picks who is injured.
export const TRAUMA_RESIST_BP_BY_QUIRK = Object.freeze({ COOL_HEADED: 3000, SPARTAN: 2000 });

// The aggregates. `morale_mult` in each is the member's morale band only (Nominal 1.00, Inspired 1.15), and only
// crew who can give orders (see combatCrew) count. Every value is indexed by rank, NOVICE first.
export const MAX_ORDERS_PER_BEAT_SMALL_HULL = 1;
export const MAX_ORDERS_PER_BEAT = 2;
// Hulls up to this tier give one order a beat, bigger ones two.
export const SMALL_HULL_MAX_TIER = 2;

// intent_reveal_tier: 0 (vague), 1 (the enemy's stance), 2 (stance, special move and exact numbers). RADAR T2 and
// T3 or a Novice Navigator or Science officer reveal 1; RADAR T4 and up or an Adept or better one reveal 2.
export const INTENT_REVEAL_RADAR_TIER = Object.freeze({ 1: 0, 2: 1, 3: 1, 4: 2, 5: 2 });
export const INTENT_REVEAL_CLASSES = Object.freeze(['NAVIGATOR', 'SCIENCE']);
export const INTENT_REVEAL_BY_RANK = Object.freeze({ NOVICE: 1, ADEPT: 2, MASTER: 2 });

// disengage_beat_delta: an Adept or better Pilot breaks off a beat sooner.
export const DISENGAGE_PILOT_MIN_RANK = 'ADEPT';
export const DISENGAGE_PILOT_BEAT_DELTA = -1;

// cargo_protection_bp: a Quartermaster's share of the hold kept on a defeat, plus a CARGO T4 or better shielded
// hold's, together at most CARGO_PROTECTION_CAP_BP.
export const QUARTERMASTER_CARGO_PROTECTION_BP = Object.freeze([1500, 2500, 3500]);
export const SHIELDED_HOLD_MIN_CARGO_TIER = 4;
export const SHIELDED_HOLD_CARGO_PROTECTION_BP = 1000;
export const CARGO_PROTECTION_CAP_BP = 6000;

// trauma_chance_mult_milli = 1000 x (1 - Doctor share x morale_mult), never below the floor.
export const DOCTOR_TRAUMA_REDUCTION = Object.freeze([0.2, 0.35, 0.5]);
export const TRAUMA_CHANCE_MULT_FLOOR_MILLI = 300;

// wear_mult_milli = 1000 x (1 - Engineer share x morale_mult), never below the floor.
export const ENGINEER_WEAR_REDUCTION = Object.freeze([0.1, 0.2, 0.3]);
export const WEAR_MULT_FLOOR_MILLI = 500;

// sentinel_response_mult_milli = 1000 x (1 - Comms Officer share x morale_mult).
export const COMMS_SENTINEL_RESPONSE_REDUCTION = Object.freeze([0.15, 0.25, 0.35]);

// enemy_stance_leak_bp: any crew member aboard, or a promoted captain, with NERVOUS_TELL gives the ship's stance away this often.
export const NERVOUS_TELL_STANCE_LEAK_BP = 1000;

// first_strike_bonus_bp: a Smuggler's ambush damage bonus, times morale_mult.
export const SMUGGLER_FIRST_STRIKE_BP = Object.freeze([800, 1400, 2000]);

// How much each component's wear is scaled by its quality grade, in thousandths, for the components a fight wears.
export const QUALITY_WEAR_MULT_MILLI = Object.freeze({ CHEAP: 1250, BASIC: 1000, ARTISAN: 700, EXOTIC: EXOTIC_WEAR_PCT * 10 });
export const COMBAT_WEAR_COMPONENTS = Object.freeze([
  'HULL', 'SHIELDS', 'WEAPONS', 'ENGINES', 'ENERGY', 'RADAR', 'SENSORS', 'STEALTH', 'COMMS', 'CARGO'
]);

// The unaffordable-tow engine restore (design 7.2). The engine computes the restore time from the hull tier and
// the engines' damage, then multiplies it by one of these two pre-baked multipliers, in thousandths:
// engine_restore_mult_milli when the Engineer (engineer_crew_id) was not hurt on the losing beat, otherwise
// engine_restore_no_eng_mult_milli. Both are held to [RESTORE_MULT_FLOOR_MILLI, RESTORE_MULT_CEILING_MILLI].
export const RESTORE_MULT_FLOOR_MILLI = 400;
export const RESTORE_MULT_CEILING_MILLI = 1100;
// An Engineer who can give orders takes this share (times morale_mult) off the restore time, by rank.
export const ENGINEER_RESTORE_REDUCTION = Object.freeze([0.15, 0.28, 0.42]);
// Each of these quirks, held by any crew member who is working and unhurt (or by a promoted captain), multiplies
// the restore time once, however many hold it. EAGER counts from Nominal morale and PERFECTIONIST once Inspired at
// 88 (`minMorale`).
export const RESTORE_QUIRK_MULT = Object.freeze({
  SPARTAN: Object.freeze({ mult: 0.9 }),
  COOL_HEADED: Object.freeze({ mult: 0.92 }),
  EAGER: Object.freeze({ mult: 0.92, minMorale: 50 }),
  PERFECTIONIST: Object.freeze({ mult: 0.92, minMorale: 88 }),
  QUICK_STUDY: Object.freeze({ mult: 0.95 })
});
// A LAZY Engineer slows its own work: a crew Engineer only with the Engineer, a promoted Engineer captain always.
export const LAZY_ENGINEER_RESTORE_MULT = 1.1;
// The captain's traits that shorten the restore, and a captain promoted from an Engineer.
export const RESTORE_TRAIT_MULT = Object.freeze({ H1_TRIM_THRUSTERS: 0.9, H5_DEAD_RECKONING: 0.85 });
export const INNATE_ENGINEER_RESTORE_MULT = 0.85;

// --- Settlement (design 7, 8.4): what this service does with the engine's signed CombatOutcomeClaim. ----------------

// The eotha.rtse.v1.CombatOutcome numbers the claim signs. They never change.
export const COMBAT_OUTCOME = Object.freeze({
  VICTORY_CLEAR: 1,
  VICTORY_ROUTED: 2,
  DEFEAT_DISABLED: 3,
  DISENGAGED: 4,
  PARLEY_ENDED: 5,
  STALEMATE_BREAK: 6
});
export const COMBAT_OUTCOME_NAMES = Object.freeze(Object.fromEntries(Object.entries(COMBAT_OUTCOME).map(([name, n]) => [n, name])));

// On DEFEAT_DISABLED the claim's restore_duration_ms is in this range; on every other outcome it is 0.
export const RESTORE_DURATION_MIN_MS = 90_000;
export const RESTORE_DURATION_MAX_MS = 600_000;

// A defeat settled later than this before the claim's completed_at_ms + restore_duration_ms is late: the ship has
// already restored itself (or is about to), so no tow fee is charged and it is not towed. A clock-skew tolerance in
// the pilot's favour (eotha-contracts PenaltyDeliveryAck.engines_offline_until_ms).
export const LATE_SETTLEMENT_TOLERANCE_MS = 5_000;

// The engine signs the end of the fight, so a claim from further ahead than this of our clock is refused.
export const COMBAT_CLAIM_MAX_FUTURE_SKEW_MS = 60_000;

// How a defeated ship recovered: towed for the fee, or disabled in place until its engines restore.
export const RECOVERY_MODE = Object.freeze({ TOWED: 'TOWED', DISABLED_RESTORING: 'DISABLED_RESTORING' });

// A crew member the engine reports hurt (injured_crew_ids) is incapacitated this long from the end of the fight, as
// an expedition trauma is; treated at an infirmary like one.
export const COMBAT_TRAUMA_DURATION_MS = 45 * 60_000;
export const COMBAT_TRAUMA_TYPE = 'COMBAT_INJURY';

// Seniority XP for each crew member a fight utilized (used_crew_ids, and a Gunner on an armed ship):
// round(captain_xp x COMBAT_CREW_XP_SHARE), held to [COMBAT_CREW_XP_MIN, COMBAT_CREW_XP_MAX], then the member's quirk
// multiplier (seniorityXpGain). It is paid only when the crew fought: on a victory (cleared or routed), or when the
// fight lasted at least COMBAT_CREW_XP_MIN_BEATS beats. beats_elapsed is the beat the fight ended on, so a fight
// that ended on its first beat (an instant disengage, a one-beat parley) pays none.
export const COMBAT_CREW_XP_SHARE = 0.25;
export const COMBAT_CREW_XP_MIN = 30;
export const COMBAT_CREW_XP_MAX = 80;
export const COMBAT_CREW_XP_MIN_BEATS = 2;

// The morale every working crew member aboard loses on a defeat: DEFEAT_MORALE_SHOCK, or
// DEFEAT_MORALE_SHOCK_CARED while a working Doctor or Chef is aboard; a member with a quirk in
// DEFEAT_MORALE_SHOCK_IMMUNE_QUIRKS loses none.
export const DEFEAT_MORALE_SHOCK = 12;
export const DEFEAT_MORALE_SHOCK_CARED = 6;
export const DEFEAT_MORALE_CARE_CLASSES = Object.freeze(['DOCTOR', 'CHEF']);
export const DEFEAT_MORALE_SHOCK_IMMUNE_QUIRKS = Object.freeze(['COOL_HEADED']);

// How the crew's quirks react to a fight once it is settled (design 4.5, 6 and 7.1), on top of everything above. Each
// applies to every working crew member aboard (morale above 0, not held by customs) whose quirk it names:
// - BY_THE_BOOK loses BY_THE_BOOK_PIRACY_MORALE_LOSS when the pilot attacked a merchant or a mining barge, in any zone
//   and however the fight ended.
// - LOYALIST, homed in a great faction, loses LOYALIST_HOME_FIGHT_MORALE_LOSS for any fight against its home faction,
//   and gains LOYALIST_RIVAL_WIN_MORALE_GAIN for a victory over that faction's rival.
// - SPARTAN gains SPARTAN_DAMAGED_WIN_MORALE_GAIN for a victory that left the hull below SPARTAN_DAMAGED_WIN_HULL_PCT.
// - PERFECTIONIST loses PERFECTIONIST_DISENGAGE_MORALE_LOSS when the pilot broke off (DISENGAGED).
export const BY_THE_BOOK_PIRACY_MORALE_LOSS = 8;
export const LOYALIST_HOME_FIGHT_MORALE_LOSS = 12;
export const LOYALIST_RIVAL_WIN_MORALE_GAIN = 6;
export const SPARTAN_DAMAGED_WIN_MORALE_GAIN = 3;
export const SPARTAN_DAMAGED_WIN_HULL_PCT = 70;
export const PERFECTIONIST_DISENGAGE_MORALE_LOSS = 6;

// The morale every working crew member aboard loses when the pilot attacked a harmless ship (a merchant or a mining
// barge), in any zone and however the fight ended, settled with the quirk reactions above. It does not stack with
// them: a member whose quirk reactions to the same fight already cost it at least this much loses only those, and one
// whose quirk losses are smaller loses this in their place.
export const CIVILIAN_ATTACK_MORALE_LOSS = 5;

// War privateering (design 6): a pilot flying a great faction's colors who wins a fight it started against a merchant
// or mining barge of that faction's rival, in a contested border system (an uncontrolled cell whose ring-1 neighbors
// include both rivals), gains this much standing with the faction whose colors it flies.
export const PRIVATEERING_STANDING_GAIN = 10;

// Strike wings (eotha-contracts 1.82.0): a pilot who wins a fight a faction's strike wing opened on it gains this much
// standing with that faction's rival, once per fight however many ships the wing had.
export const STRIKE_WING_RIVAL_STANDING_GAIN = 25;

// Crimes (design 6, phase 2B): a pilot who attacks a merchant, a mining barge or a Sentinel in a faction's space is
// punished by the faction whose standing the claim changes (rep_target_faction, the faction controlling the system),
// on top of that standing change. Only a great faction (alpha, beta, gamma) punishes; a claim naming no great faction
// imposes neither of these. A crime on a guild shipyard's neutral ground (crime_guild_id, eotha-contracts 1.47.0) is
// punished by no faction: its lockout bars the shipyard it names and the guild bans the pilot (src/config/guild.js).
// - station_lockout_min: the stations the claim names (lockout_station_ids, 1.37.0: the faction's stations and outposts
//   in the fight's system, never its stations elsewhere) refuse the pilot docking for that many minutes from the end
//   of the fight (completed_at_ms). Each is a station lockout as a customs capture imposes one (StationLockout, tier
//   COMBAT_LOCKOUT_TIER), carried by station id in the signed enforcement projection. A claim naming no station (an
//   engine older than 1.37.0) bars none.
// - issue_customs_citation: a customs citation by the faction for COMBAT_CITATION_MS from the end of the fight, as a
//   filled mining Patrol Alert issues one: every docking at the faction's stations is inspected while it runs.
// Both are counted from the end of the fight, so a late settlement can neither extend nor revive them.
export const COMBAT_CITATION_MS = 60 * 60_000;
// The StationLockout.tier of a combat crime's lockout: it is no customs capture (CustomsCaptureTier 1 to 4).
export const COMBAT_LOCKOUT_TIER = 0;

// Bounds on a relayed claim's lists and strings, far above anything the engine signs.
export const COMBAT_CLAIM_MAX_LIST = 64;
export const COMBAT_CLAIM_MAX_STRING = 256;
