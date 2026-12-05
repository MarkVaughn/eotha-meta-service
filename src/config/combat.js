// Combat (eotha-contracts 1.33.0): the numbers the meta-service bakes into the session token's `combat` claim. The
// engine never reads a crew class, rank, quirk or trait: it executes the orders and bonuses computed here (see
// src/lib/combat-orders.js for the claim itself). Pure data.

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

// What each order costs from CombatState.player_energy and how many beats it cools down for.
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
// flare of its own when no Smuggler gives one. A ship order has no crew member (`crew_id` "") and full strength.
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

// enemy_stance_leak_bp: any crew member aboard with NERVOUS_TELL gives the ship's stance away this often.
export const NERVOUS_TELL_STANCE_LEAK_BP = 1000;

// first_strike_bonus_bp: a Smuggler's ambush damage bonus, times morale_mult.
export const SMUGGLER_FIRST_STRIKE_BP = Object.freeze([800, 1400, 2000]);

// How much each component's wear is scaled by its quality grade, in thousandths, for the components a fight wears.
export const QUALITY_WEAR_MULT_MILLI = Object.freeze({ CHEAP: 1250, BASIC: 1000, ARTISAN: 700 });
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
// A LAZY Engineer slows its own work: only with the Engineer, and only when the Engineer itself is LAZY.
export const LAZY_ENGINEER_RESTORE_MULT = 1.1;
// The captain's traits that shorten the restore, and a captain promoted from an Engineer.
export const RESTORE_TRAIT_MULT = Object.freeze({ H1_TRIM_THRUSTERS: 0.9, H5_DEAD_RECKONING: 0.85 });
export const INNATE_ENGINEER_RESTORE_MULT = 0.85;
