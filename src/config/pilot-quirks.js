// The starter pilot quirks: three for each of the eight motivations of the onboarding story. The one a pilot rolls is
// stored as its starter captain's `quirkId` and is in force from then on as one of the captain's effect ids
// (effectIdsFor), so it reaches the same places traits do:
//   ship    attribute effects signed into ShipAttributes (applyShipEffects)
//   crew    crew terms (traitCrewTerms)
//   xpMult  Captain XP (doctrineXpMult)
//   inspectShield  customs inspection (crewCustomsMults)
//   terms   the meta-service's own prices and payouts (quirkMult, quirkSum)
// The captain skills that act on those are listed here too (SKILL_TERMS), so one lookup serves both.

export const MOTIVATIONS = Object.freeze(['EXPLORATION', 'WEALTH', 'COMMUNITY', 'POWER', 'REVENGE', 'FREEDOM', 'LEGACY', 'DEBT']);

const quirk = (motivation, name, effects) => Object.freeze({ motivation, name, ...effects });
const mult = (value) => ({ mult: value });
const add = (value) => ({ add: value });

export const PILOT_QUIRKS = Object.freeze({
  PQ_STARGAZER: quirk('EXPLORATION', 'Stargazer', { ship: { sensor_range_m: mult(1.1), sensor_cooldown_mult: mult(0.9) } }),
  PQ_DEEP_HORIZON: quirk('EXPLORATION', 'Horizon-Chaser', { ship: { radar_range_m: mult(1.1), identification_range_m: mult(1.1) } }),
  PQ_CHART_KEEPER: quirk('EXPLORATION', 'Chart-Keeper', { terms: { chartPayoutMult: 1.15, researchXpMult: 1.1 } }),
  PQ_ASSAYER_EAR: quirk('WEALTH', "Assayer's Ear", { ship: { tuning_tolerance_hz: add(15), extraction_rate_mult: mult(1.08) } }),
  PQ_SHREWD_FACTOR: quirk('WEALTH', 'Shrewd Factor', { crew: { signingMult: 0.9 }, terms: { oreSaleMult: 1.06 } }),
  PQ_TIGHT_STOWAGE: quirk('WEALTH', 'Tight Stowage', { ship: { cargo_capacity_m3: mult(1.08), docking_time_mult: mult(0.9) } }),
  PQ_WARM_BERTH: quirk('COMMUNITY', 'Warm Berth', { crew: { startMorale: 8, moraleDecayMult: 0.85 } }),
  PQ_GOOD_NEIGHBOR: quirk('COMMUNITY', 'Good Neighbor', { terms: { repGainMult: 1.15, innCostMult: 0.9 } }),
  PQ_LIFEBOAT_HAND: quirk('COMMUNITY', 'Lifeboat Hand', { ship: { passenger_capacity: add(1) }, terms: { passagePayoutMult: 1.15 } }),
  PQ_HEAVY_TRIGGER: quirk('POWER', 'Heavy Trigger', { ship: { weapon_dps: mult(1.08), weapon_range_m: mult(1.08) } }),
  PQ_IRON_NERVE: quirk('POWER', 'Iron Nerve', { ship: { max_hull_hp: mult(1.1), shield_regen_rate: mult(1.1) } }),
  PQ_COLD_TRANSPONDER: quirk('POWER', 'Cold Transponder', { ship: { stealth_rating: add(0.08) }, inspectShield: 0.1 }),
  PQ_GRUDGE_TRIGGER: quirk('REVENGE', 'Grudge Trigger', { ship: { weapon_dps: mult(1.1), energy_regen_rate: mult(1.08) } }),
  PQ_RELENTLESS_TRAIL: quirk('REVENGE', 'Relentless Trail', { ship: { max_speed_mps: mult(1.08), identification_range_m: mult(1.1) } }),
  PQ_SCORCHED_LEDGER: quirk('REVENGE', 'Scorched Ledger', { terms: { combatPayoutMult: 1.15, repairCostMult: 0.9 } }),
  PQ_DARK_RUNNER: quirk('FREEDOM', 'Dark Runner', { ship: { covert_exposure_mult: mult(0.88), stealth_rating: add(0.06) } }),
  PQ_CLEAN_TRANSPONDER: quirk('FREEDOM', 'Slip-the-Catch', { inspectShield: 0.1, terms: { bribeCostMult: 0.9 } }),
  PQ_FRONTIER_BURNER: quirk('FREEDOM', 'Frontier Burner', { ship: { max_speed_mps: mult(1.08), docking_time_mult: mult(0.85) } }),
  PQ_MENTOR_EYE: quirk('LEGACY', "Mentor's Eye", { xpMult: 1.1, terms: { crewXpMult: 1.15 } }),
  PQ_KNOWN_HULL: quirk('LEGACY', 'Known Hull', { crew: { startMorale: 8 }, terms: { trainingFeeMult: 0.85 } }),
  PQ_BUILT_TO_LAST: quirk('LEGACY', 'Built to Last', { ship: { energy_capacity: mult(1.08) }, terms: { repairCostMult: 0.85 } }),
  PQ_SCRAP_FITTER: quirk('DEBT', 'Scrap-Fitter', { terms: { repairCostMult: 0.85, outfitDiscount: 0.08 } }),
  PQ_HOT_BERTH: quirk('DEBT', 'Hot Berth', { ship: { docking_time_mult: mult(0.85) }, terms: { cooldownMult: 0.8 } }),
  PQ_LEAN_PAYROLL: quirk('DEBT', 'Lean Payroll', { crew: { wageMult: 0.88 }, terms: { innCostMult: 0.9 } })
});

// The terms of the captain skills (src/config/captain.js TRAITS) that act on the meta-service's own payouts, prices,
// reputation and mission slots. They are read as a quirk's `terms` are, so a skill and a quirk on the same term
// combine as two quirks would: multipliers multiply (the order makes no difference), shares add.
export const SKILL_TERMS = Object.freeze({
  H4_MODULAR_CABINS: Object.freeze({ passagePayoutMult: 1.1 }),
  // Signed into the combat claim in basis points, for the engine; their traits' texts show the same numbers.
  H7_BREAK_TURN: Object.freeze({ evasiveDamageCutBp: 1500 }),
  S7_FIRING_SOLUTION: Object.freeze({ openingDamageBonusBp: 1500 }),
  // `chartPayoutMult` is a chart sale's, `chartingPayoutMult` a charting mission's (Chart-Keeper raises only the sale).
  S4_DEEP_SURVEYOR: Object.freeze({ researchPayoutMult: 1.25, chartingPayoutMult: 1.25, chartPayoutMult: 1.25 }),
  S5_PROSPECTOR_EYE: Object.freeze({ gatherPayoutMult: 1.2, oreSaleMult: 1.15 }),
  // `sharedMissionSlots` are extra missions of either shared type, not of each (missionLimits).
  S6_ASTROGATOR_PRIME: Object.freeze({ sharedMissionSlots: 1, cooldownMult: 0.65 }),
  // `rivalPatrolStanding` is the standing a won fight against a faction's patrol earns with its rival.
  C4_FACTION_ENVOY: Object.freeze({ repGainMult: 1.5, rivalPatrolStanding: 15 }),
  // `lowSecMasterHires` above 0 waives a Master's standing requirement at a low or null security dock.
  C6_SHADOW_BROKER: Object.freeze({ covertPayoutMult: 1.2, lowSecMasterHires: 1 }),
  // A bridge order's energy cost, and how far below Nominal morale a member can still give one.
  C7_BATTLE_STATIONS: Object.freeze({ orderEnergyMult: 0.85, orderMoraleReduction: 10 })
});

const termsOf = (id) => PILOT_QUIRKS[id]?.terms ?? SKILL_TERMS[id];

export const isPilotQuirk = (id) => Object.hasOwn(PILOT_QUIRKS, id);

export const quirkIdsOf = (motivation) => Object.keys(PILOT_QUIRKS).filter((id) => PILOT_QUIRKS[id].motivation === motivation);

/** The product of the multiplier `term` over the quirks and skills among `effectIds`, 1 with none. */
export const quirkMult = (effectIds, term) => effectIds.reduce((product, id) => product * (termsOf(id)?.[term] ?? 1), 1);

/** The sum of the share `term` over the quirks and skills among `effectIds`, 0 with none. */
export const quirkSum = (effectIds, term) => effectIds.reduce((sum, id) => sum + (termsOf(id)?.[term] ?? 0), 0);

/** `credits` raised or lowered by the quirk and skill multiplier `term`, in whole credits. */
export const quirkCredits = (credits, effectIds, term) => Math.round(Math.round(credits * quirkMult(effectIds, term) * 1e6) / 1e6);
