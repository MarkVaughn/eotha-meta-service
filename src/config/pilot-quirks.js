// The starter pilot quirks: three for each of the eight motivations of the onboarding story. The one a pilot rolls is
// stored as its starter captain's `quirkId` and is in force from then on as one of the captain's effect ids
// (effectIdsFor), so it reaches the same places traits do:
//   ship    attribute effects signed into ShipAttributes (applyShipEffects)
//   crew    crew terms (traitCrewTerms)
//   xpMult  Captain XP (doctrineXpMult)
//   inspectShield  customs inspection (crewCustomsMults)
//   terms   the meta-service's own prices and payouts (quirkMult, quirkSum)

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

export const isPilotQuirk = (id) => Object.hasOwn(PILOT_QUIRKS, id);

export const quirkIdsOf = (motivation) => Object.keys(PILOT_QUIRKS).filter((id) => PILOT_QUIRKS[id].motivation === motivation);

/** The product of the multiplier `term` over the quirks among `effectIds`, 1 with none. */
export const quirkMult = (effectIds, term) => effectIds.reduce((product, id) => product * (PILOT_QUIRKS[id]?.terms?.[term] ?? 1), 1);

/** The sum of the share `term` over the quirks among `effectIds`, 0 with none. */
export const quirkSum = (effectIds, term) => effectIds.reduce((sum, id) => sum + (PILOT_QUIRKS[id]?.terms?.[term] ?? 0), 0);

/** `credits` raised or lowered by the quirk multiplier `term`, in whole credits. */
export const quirkCredits = (credits, effectIds, term) => Math.round(Math.round(credits * quirkMult(effectIds, term) * 1e6) / 1e6);
