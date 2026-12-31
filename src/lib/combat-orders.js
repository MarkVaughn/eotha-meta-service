// The session token's combat claims (eotha-contracts 1.33.0, design 4.5, 7.2 and 8.3): `combat`, the crew orders
// and bonuses the engine executes in a fight, and `engines_offline_until_ms` and `engines_offline_started_at_ms`, when
// a ship disabled in place after a defeat gets its engines back and when that restore began. The engine never reads a crew class, rank, quirk or trait, so everything they mean
// for a fight is computed here, from the ship's components, its active crew and the captain, and signed as numbers.
// The constants are src/config/combat.js.
import {
  CARGO_PROTECTION_CAP_BP,
  CLASS_ORDERS,
  COMBAT_ORDERS,
  COMBAT_ORDER_ID,
  COMBAT_WEAR_COMPONENTS,
  COMMS_SENTINEL_RESPONSE_REDUCTION,
  DISENGAGE_PILOT_BEAT_DELTA,
  DISENGAGE_PILOT_MIN_RANK,
  DOCTOR_TRAUMA_REDUCTION,
  ENGINEER_RESTORE_REDUCTION,
  ENGINEER_WEAR_REDUCTION,
  FLAKY_RELIABILITY_BP,
  FLAKY_RELIABILITY_MORALE,
  FULL_RELIABILITY_BP,
  INNATE_ENGINEER_RESTORE_MULT,
  INTENT_REVEAL_BY_RANK,
  INTENT_REVEAL_CLASSES,
  INTENT_REVEAL_RADAR_TIER,
  LAZY_ENGINEER_RESTORE_MULT,
  LOYALIST_RIVAL_STRENGTH_BONUS,
  MAX_ORDERS_PER_BEAT,
  MAX_ORDERS_PER_BEAT_SMALL_HULL,
  NERVOUS_TELL_STANCE_LEAK_BP,
  ORDER_RANK_MILLI,
  QUALITY_WEAR_MULT_MILLI,
  QUARTERMASTER_CARGO_PROTECTION_BP,
  RESTORE_MULT_CEILING_MILLI,
  RESTORE_MULT_FLOOR_MILLI,
  RESTORE_QUIRK_MULT,
  RESTORE_TRAIT_MULT,
  SHIELDED_HOLD_CARGO_PROTECTION_BP,
  SHIELDED_HOLD_MIN_CARGO_TIER,
  SHIP_DECOY_FLARE_MIN_STEALTH_TIER,
  SHIP_ORDER_STRENGTH_MILLI,
  SMALL_HULL_MAX_TIER,
  SMUGGLER_FIRST_STRIKE_BP,
  TRAUMA_CHANCE_MULT_FLOOR_MILLI,
  TRAUMA_RESIST_BP_BY_QUIRK,
  WEAR_MULT_FLOOR_MILLI,
  orderEnergyCost
} from '../config/combat.js';
import {
  CREW_CLASSES,
  INSPIRED_MORALE_THRESHOLD,
  MORALE_MULT,
  NOMINAL_MORALE_THRESHOLD,
  QUIRKS,
  RANKS,
  effectiveMorale,
  effectiveMoraleMult,
  innateMember,
  withCaptain
} from '../config/crew.js';
import { FACTION_IDS, rivalFaction } from '../config/factions.js';
import { defaultComponents } from '../config/components.js';
import { advancedMechanicsActive, normalizeQuality } from '../config/outfitting.js';
import { quirkCredits, quirkSum } from '../config/pilot-quirks.js';
import { effectIdsFor } from './captain.js';
import { activeCrewOf } from './crew.js';
import { isTraumatized } from './infirmary.js';

const rankIndex = (rank) => RANKS.indexOf(rank);
const quirkKey = (member) => QUIRKS[member.quirkId]?.key ?? null;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
// Products of fractions are rounded to six decimals before they become thousandths, so 0.85 x 0.9 signs as 765.
const toMilli = (value) => Math.round(Math.round(value * 1e6) / 1e3);

/** Aboard and at work: not held by customs and not resigned (morale 0). */
const working = (member) => member.morale > 0 && !member.detained;

/**
 * Whether `member` (an active crew row as activeCrewOf reads it) can give a bridge order at `nowMs`: working, not
 * incapacitated by a trauma, of a known class and rank, and at `minMorale` or better (Nominal unless a captain skill
 * lowers it for the orders, see combatOrders; with the Flying Colors shift, see effectiveMorale).
 */
export const canGiveOrders = (member, nowMs, minMorale = NOMINAL_MORALE_THRESHOLD) => working(member)
  && !isTraumatized(member, nowMs)
  && Boolean(CREW_CLASSES[member.crewClass])
  && rankIndex(member.rank) >= 0
  && effectiveMorale(member) >= minMorale;

/**
 * The aggregates' `morale_mult` of a member who can give orders: its morale band alone, Inspired (from 85, or a
 * Perfectionist's 88) 1.15 and otherwise Nominal 1.00. The quirk class terms count in order strength only.
 */
export const combatMoraleMult = (member) =>
  (effectiveMorale(member) >= (QUIRKS[member.quirkId]?.inspiredAt ?? INSPIRED_MORALE_THRESHOLD) ? MORALE_MULT.INSPIRED : MORALE_MULT.NOMINAL);

/**
 * An order's strength in thousandths for a member who can give orders: round(1000 x RANK x mult), where mult is
 * its effectiveMoraleMult (the morale band plus the quirk class terms) plus `bonus`.
 */
export const orderStrengthMilli = (member, bonus = 0) =>
  Math.round(ORDER_RANK_MILLI[member.rank] * toMilli(effectiveMoraleMult(member) + bonus) / 1000);

// The great faction a LOYALIST homed in a faction fights hardest (src/config/factions.js), re-exported for the settlement.
export { rivalFaction };

/** The order `member` (who can give orders) carries for `orderId`, in the claim's shape. */
function crewOrder(member, orderId) {
  const { cooldownBeats } = COMBAT_ORDERS[orderId];
  const key = quirkKey(member);
  const flaky = key === 'FLAKY' && effectiveMorale(member) < FLAKY_RELIABILITY_MORALE;
  const entry = {
    order_id: orderId,
    crew_id: member.id,
    strength_milli: orderStrengthMilli(member),
    cooldown_beats: cooldownBeats,
    energy_cost: orderEnergyCost(orderId, member.rank),
    reliability_bp: flaky ? FLAKY_RELIABILITY_BP : FULL_RELIABILITY_BP
  };
  // A LOYALIST will not fire on its home faction and fights its rival harder. Only a great faction is a home it
  // refuses: an independent loyalist still fights independent pirates.
  if (key === 'LOYALIST' && FACTION_IDS.includes(member.homeFactionId)) {
    entry.refuse_faction = member.homeFactionId;
    const rival = rivalFaction(member.homeFactionId);
    if (rival) {
      entry.bonus_faction = rival;
      entry.bonus_strength_milli = orderStrengthMilli(member, LOYALIST_RIVAL_STRENGTH_BONUS);
    }
  }
  return entry;
}

/** `{ tier, healthPct, quality }` of the `type` component among `components`, tier 0 when there is none. */
function component(components, type) {
  const found = components.find((c) => c?.type === type);
  return { tier: Number.isInteger(found?.tier) ? found.tier : 0, healthPct: found?.healthPct ?? 100, quality: normalizeQuality(found?.quality) };
}

/** The tier of a tier-driven mechanic: the component's tier while it works (50% health or better), otherwise 0. */
function workingTier(components, type) {
  const { tier, healthPct } = component(components, type);
  return advancedMechanicsActive(healthPct) ? tier : 0;
}

/**
 * The bridge orders, in order of CombatOrderId. Each member who can give orders grants its class's orders. Two
 * members granting the same order (a Diplomat's and a Smuggler's parley) give one, the stronger (the earlier hired
 * on a tie), since the pilot names an order, not a crew member. A ship with a working STEALTH T3 or better carries
 * its own decoy flare (no crew member, full strength), which gives way only to a Smuggler's stronger one, or to one as
 * strong that carries a LOYALIST's rival bonus: on a plain tie the ship's costs less. The captain's `traits` may lower
 * the morale an order takes and what a crew order costs (C7_BATTLE_STATIONS), never the ship's own flare; a member
 * whose strength is 0 at its morale gives none.
 */
function combatOrders(crew, components, traits, nowMs) {
  const byOrder = new Map();
  const minMorale = NOMINAL_MORALE_THRESHOLD - quirkSum(traits, 'orderMoraleReduction');
  for (const member of crew) {
    if (!canGiveOrders(member, nowMs, minMorale)) continue;
    for (const orderId of CLASS_ORDERS[member.crewClass] ?? []) {
      const entry = crewOrder(member, orderId);
      if (entry.strength_milli <= 0) continue;
      entry.energy_cost = quirkCredits(entry.energy_cost, traits, 'orderEnergyMult');
      const held = byOrder.get(orderId);
      if (!held || entry.strength_milli > held.strength_milli) byOrder.set(orderId, entry);
    }
  }
  const flare = byOrder.get(COMBAT_ORDER_ID.DECOY_FLARE);
  const smugglerFlareWins = flare && (flare.strength_milli > SHIP_ORDER_STRENGTH_MILLI
    || (flare.strength_milli === SHIP_ORDER_STRENGTH_MILLI && flare.bonus_faction));
  if (!smugglerFlareWins && workingTier(components, 'STEALTH') >= SHIP_DECOY_FLARE_MIN_STEALTH_TIER) {
    const { energyCost, cooldownBeats } = COMBAT_ORDERS[COMBAT_ORDER_ID.DECOY_FLARE];
    byOrder.set(COMBAT_ORDER_ID.DECOY_FLARE, {
      order_id: COMBAT_ORDER_ID.DECOY_FLARE,
      crew_id: '',
      strength_milli: SHIP_ORDER_STRENGTH_MILLI,
      cooldown_beats: cooldownBeats,
      energy_cost: energyCost,
      reliability_bp: FULL_RELIABILITY_BP
    });
  }
  return [...byOrder.values()].sort((a, b) => a.order_id - b.order_id);
}

/**
 * The crew a fight can hurt: every active member aboard (not held by customs), each with how much harder it is to
 * hurt (`trauma_resist_bp`, COOL_HEADED 3000 and SPARTAN 2000), which is left out when it is 0 to keep the token small.
 */
const crewPool = (crew) => crew
  .filter((member) => !member.detained)
  .map((member) => {
    const resist = TRAUMA_RESIST_BP_BY_QUIRK[quirkKey(member)] ?? 0;
    return { crew_id: member.id, ...(resist > 0 && { trauma_resist_bp: resist }) };
  });

/** The sum over the members of `crewClass` among `able` of `values[rank] x morale_mult`. */
const classShare = (able, crewClass, values) => able
  .filter((member) => member.crewClass === crewClass)
  .reduce((sum, member) => sum + values[rankIndex(member.rank)] * combatMoraleMult(member), 0);

/**
 * The two engine-restore multipliers (design 7.2), in thousandths and held to [400, 1100]. Each quirk of
 * RESTORE_QUIRK_MULT counts once when a working, unhurt crew member or a promoted captain holds it (at its
 * `minMorale`); the captain's H1_TRIM_THRUSTERS and H5_DEAD_RECKONING and a captain promoted from an Engineer
 * count too. With the Engineer (`engineer`, one who can give orders) its rank share times morale_mult comes off,
 * and a LAZY Engineer, crew or captain, adds 10% once. Without it (the Engineer was hurt on the losing beat), the
 * Engineer's own quirk no longer counts.
 */
function restoreMultipliers(crew, traits, engineer, nowMs) {
  const captain = traits.map(innateMember).find(Boolean) ?? null;
  const captainMult = traits.reduce((mult, id) => mult * (RESTORE_TRAIT_MULT[id] ?? 1), 1)
    * (captain?.crewClass === 'ENGINEER' ? INNATE_ENGINEER_RESTORE_MULT : 1);
  const holders = crew.filter((member) => working(member) && !isTraumatized(member, nowMs));
  const quirkMult = (without) => {
    const present = [...holders.filter((member) => member !== without), ...(captain ? [captain] : [])];
    return Object.entries(RESTORE_QUIRK_MULT).reduce((mult, [key, { mult: factor, minMorale = 0 }]) =>
      (present.some((member) => quirkKey(member) === key && effectiveMorale(member) >= minMorale) ? mult * factor : mult), 1);
  };
  const held = (value) => clamp(toMilli(value), RESTORE_MULT_FLOOR_MILLI, RESTORE_MULT_CEILING_MILLI);
  const lazyMult = (...members) => (members.some((member) => member?.crewClass === 'ENGINEER' && quirkKey(member) === 'LAZY')
    ? LAZY_ENGINEER_RESTORE_MULT : 1);
  const withoutEngineer = held(quirkMult(engineer) * captainMult * lazyMult(captain));
  if (!engineer) return { withEngineer: withoutEngineer, withoutEngineer };
  const engineerMult = 1 - ENGINEER_RESTORE_REDUCTION[rankIndex(engineer.rank)] * combatMoraleMult(engineer);
  return { withEngineer: held(engineerMult * quirkMult(null) * captainMult * lazyMult(engineer, captain)), withoutEngineer };
}

/**
 * The bonuses the whole ship fights with (design 4.5 and 8.3), from the crew who can give orders, the captain's
 * `traits` (effect ids: see effectIdsFor) and the components. `engineer_crew_id` names the Engineer whose injury
 * switches the engine to `engine_restore_no_eng_mult_milli`; it is absent without one. The design gives no rule yet
 * for `accuracy_bonus_bp`, `evasion_bonus_bp`, `salvage_bonus_bp` and `parley_discount_bp`, so they are left out
 * (absent reads as 0, no bonus) until it does. `enemy_stance_leak_bp`, `evasive_damage_cut_bp` and
 * `opening_damage_bonus_bp` are left out when 0 too, which keeps the fullest roster's claim under 3.25 KB (3328 bytes).
 */
function combatAggregates(crew, components, traits, nowMs) {
  const able = crew.filter((member) => canGiveOrders(member, nowMs));
  const hullTier = clamp(component(components, 'HULL').tier || 1, 1, 5);
  const radarReveal = INTENT_REVEAL_RADAR_TIER[clamp(workingTier(components, 'RADAR'), 1, 5)];
  const crewReveal = able.filter((member) => INTENT_REVEAL_CLASSES.includes(member.crewClass))
    .reduce((best, member) => Math.max(best, INTENT_REVEAL_BY_RANK[member.rank]), 0);
  const engineer = able.find((member) => member.crewClass === 'ENGINEER') ?? null;
  const restore = restoreMultipliers(crew, traits, engineer, nowMs);
  const shieldedHold = workingTier(components, 'CARGO') >= SHIELDED_HOLD_MIN_CARGO_TIER ? SHIELDED_HOLD_CARGO_PROTECTION_BP : 0;
  const stanceLeak = withCaptain(crew, traits).some((member) => !member.detained && quirkKey(member) === 'NERVOUS_TELL')
    ? NERVOUS_TELL_STANCE_LEAK_BP : 0;
  const evasiveCut = quirkSum(traits, 'evasiveDamageCutBp');
  const openingBonus = quirkSum(traits, 'openingDamageBonusBp');
  return {
    max_orders_per_beat: hullTier <= SMALL_HULL_MAX_TIER ? MAX_ORDERS_PER_BEAT_SMALL_HULL : MAX_ORDERS_PER_BEAT,
    disengage_beat_delta: able.some((member) => member.crewClass === 'PILOT' && rankIndex(member.rank) >= rankIndex(DISENGAGE_PILOT_MIN_RANK))
      ? DISENGAGE_PILOT_BEAT_DELTA : 0,
    intent_reveal_tier: Math.max(radarReveal, crewReveal),
    cargo_protection_bp: Math.min(CARGO_PROTECTION_CAP_BP,
      Math.round(classShare(able, 'QUARTERMASTER', QUARTERMASTER_CARGO_PROTECTION_BP)) + shieldedHold),
    trauma_chance_mult_milli: Math.max(TRAUMA_CHANCE_MULT_FLOOR_MILLI, toMilli(1 - classShare(able, 'DOCTOR', DOCTOR_TRAUMA_REDUCTION))),
    wear_mult_milli: Math.max(WEAR_MULT_FLOOR_MILLI, toMilli(1 - classShare(able, 'ENGINEER', ENGINEER_WEAR_REDUCTION))),
    sentinel_response_mult_milli: toMilli(1 - classShare(able, 'COMMS_OFFICER', COMMS_SENTINEL_RESPONSE_REDUCTION)),
    first_strike_bonus_bp: Math.round(classShare(able, 'SMUGGLER', SMUGGLER_FIRST_STRIKE_BP)),
    ...(stanceLeak > 0 && { enemy_stance_leak_bp: stanceLeak }),
    ...(evasiveCut > 0 && { evasive_damage_cut_bp: evasiveCut }),
    ...(openingBonus > 0 && { opening_damage_bonus_bp: openingBonus }),
    ...(engineer && { engineer_crew_id: engineer.id }),
    engine_restore_mult_milli: restore.withEngineer,
    engine_restore_no_eng_mult_milli: restore.withoutEngineer,
    quality_wear_mult_milli: Object.fromEntries(COMBAT_WEAR_COMPONENTS
      .map((type) => [type, component(components, type)])
      .filter(([, c]) => c.tier > 0)
      .map(([type, c]) => [type, QUALITY_WEAR_MULT_MILLI[c.quality]]))
  };
}

/**
 * The `combat` claim of a ship with `components` (`{ type, tier, quality, healthPct }`), its active `crew` (rows as
 * activeCrewOf reads them: `detained` and the Flying Colors shift marked) and its captain's `traits` (effect ids,
 * see effectIdsFor), at `nowMs`: `{ orders, crew_pool, aggregates }` (design 8.3). An order's `refuse_faction`,
 * `bonus_faction` and `bonus_strength_milli` are present only for a LOYALIST, and `aggregates.engineer_crew_id`
 * only with an Engineer who can give orders.
 */
export function computeCombatClaim({ components = [], crew = [], traits = [], nowMs = Date.now() } = {}) {
  return {
    orders: combatOrders(crew, components, traits, nowMs),
    crew_pool: crewPool(crew),
    aggregates: combatAggregates(crew, components, traits, nowMs)
  };
}

/**
 * The restore countdown of a ship disabled in place after a defeat (`ship`, a Spaceship row or null) at `nowMs`, as
 * combat settlement stored it: `{ startedAtMs, untilMs }` in Unix ms, both 0 when the engines work (no countdown, or
 * one already over).
 */
export function enginesOfflineWindow(ship, nowMs = Date.now()) {
  const untilMs = ship?.enginesOfflineUntil?.getTime() ?? 0;
  const startedAtMs = ship?.enginesOfflineStartedAt?.getTime() ?? 0;
  return untilMs > nowMs ? { startedAtMs, untilMs } : { startedAtMs: 0, untilMs: 0 };
}

/**
 * The combat claims of a session token for the pilot's active `ship` (a Spaceship row with its `components`, or null
 * before the ship row exists, which flies the default Tier 1 loadout), its active `crew` and its `captain` (a Captain
 * row, or null): `{ engines_offline_until_ms, engines_offline_started_at_ms, combat }`, the restore countdown 0 when
 * the engines work (enginesOfflineWindow).
 */
export function combatClaimsFor({ ship, crew = [], captain = null, nowMs = Date.now() }) {
  const components = ship?.components?.length ? ship.components : defaultComponents();
  const engines = enginesOfflineWindow(ship, nowMs);
  return {
    engines_offline_until_ms: engines.untilMs,
    engines_offline_started_at_ms: engines.startedAtMs,
    combat: computeCombatClaim({ components, crew, traits: captain ? effectIdsFor(captain) : [], nowMs })
  };
}

/**
 * `db` is the Prisma client or an open transaction. The combat claims of a token reissued for `playerId`, read
 * fresh (see combatClaimsFor), so a reissue always carries the crew and components as they are now.
 */
export async function combatClaims(db, playerId, nowMs = Date.now()) {
  const ship = await db.spaceship.findFirst({
    where: { playerId, active: true },
    orderBy: { createdAt: 'asc' },
    include: { components: true }
  });
  const captain = await db.captain.findUnique({ where: { playerId } });
  const crew = ship ? await activeCrewOf(db, ship.id) : [];
  return combatClaimsFor({ ship, crew, captain, nowMs });
}
