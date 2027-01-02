// Using an exotic blueprint (eotha-contracts 1.88.0): what a dock can do for one fitted component, and doing it. The
// routes are src/routes/game/exotic.js; the blueprints held are src/lib/shellworld.js.
import { COMBAT_WEAR_COMPONENTS } from '../config/combat.js';
import { COMPONENT_TYPES, ESSENTIAL_COMPONENTS, MIN_TIER, computeShipAttributes, upgradeCost } from '../config/components.js';
import { EXOTIC_PRICED_RESULTS, EXOTIC_RESULT } from '../config/exotic.js';
import {
  EXOTIC_BONUS_PCT, EXOTIC_LABOUR_PCT, EXOTIC_QUALITY, EXOTIC_WEAR_PCT, STANDING_GATED_MIN_STANDING, STANDING_GATED_TIER,
  exoticLabour, normalizeQuality, outfitPrice
} from '../config/outfitting.js';
import { quirkSum } from '../config/pilot-quirks.js';
import { ComponentType } from './contracts/penalty/eotha/common/v1/ship.js';
import { CREDIT_REASONS, changeCredits } from './credits.js';
import { dockHandles } from './outfitting-station.js';
import { useBlueprint } from './shellworld.js';
import { toLoadout } from './ship.js';

/** `COMPONENT_TYPE_<name>` of every component, as the request names one. */
export const componentTypeName = (type) => `COMPONENT_TYPE_${type}`;

// COMPONENT_TYPES in the order of the contracts' ComponentType numbers.
const BY_TYPE_NUMBER = [...COMPONENT_TYPES].sort((a, b) => ComponentType[componentTypeName(a)] - ComponentType[componentTypeName(b)]);

// The `type` component the ship carries: its row, or the starter part an essential component without one stands for.
function fittedPart(components, type) {
  const row = components.find((c) => c.type === type);
  return {
    type,
    tier: row?.tier ?? (ESSENTIAL_COMPONENTS.includes(type) ? MIN_TIER : 0),
    quality: normalizeQuality(row?.quality),
    healthPct: row?.healthPct ?? 100
  };
}

// `components` with `part` made exotic.
const withExotic = (components, part) => [...components.filter((c) => c.type !== part.type), { ...part, quality: EXOTIC_QUALITY }];

// Whether making `part` exotic changes anything on it: the wear it takes in a fight, or what the parts themselves add
// up to, before captain and crew. Judged on the whole part: damage a repair undoes does not decide it.
function wouldChange(components, part) {
  if (part.quality === EXOTIC_QUALITY) return false;
  if (COMBAT_WEAR_COMPONENTS.includes(part.type)) return true;
  const whole = { ...part, healthPct: 100 };
  const before = computeShipAttributes([...components.filter((c) => c.type !== part.type), whole]);
  const after = computeShipAttributes(withExotic(components, whole));
  return Object.keys({ ...before, ...after }).some((name) => before[name] !== after[name]);
}

/** `ExoticBlueprints` for `held` unused blueprints. */
export const blueprintsView = (held) => ({
  held, bonus_pct: EXOTIC_BONUS_PCT, wear_pct: EXOTIC_WEAR_PCT, labour_pct: EXOTIC_LABOUR_PCT
});

/**
 * What the dock of the verified `receipt` can do for the `type` component of `ship` (lockActiveShip's result or
 * readActiveShip's): `{ part, result, labour, attributesAfter }`. `result` is an EXOTIC_RESULT; `labour` is 0 unless
 * the dock could do the work; `attributesAfter` is null for a part not fitted or with nothing to change. `terms` is
 * dockStanding's answer, `held` the blueprints and `credits` the balance.
 */
export function exoticWork({ ship, type, receipt, terms, held, credits }) {
  const part = fittedPart(ship.components, type);
  const none = { part, labour: 0, attributesAfter: null };
  if (part.tier === 0) return { ...none, result: EXOTIC_RESULT.NOT_FITTED };
  if (!wouldChange(ship.components, part)) return { ...none, result: EXOTIC_RESULT.NO_EFFECT };

  const list = exoticLabour(upgradeCost(0, part.tier, type));
  const labour = outfitPrice({
    qualityBase: list,
    discount: terms.discount + quirkSum(ship.traits, 'outfitDiscount'),
    hostileMult: terms.hostileMult
  });
  const result = !dockHandles(receipt, type, part.tier) ? EXOTIC_RESULT.DOCK_CANNOT
    : terms.barred ? EXOTIC_RESULT.TERMINAL_BARRED
      : terms.factionId && part.tier >= STANDING_GATED_TIER && terms.standing < STANDING_GATED_MIN_STANDING ? EXOTIC_RESULT.STANDING_TOO_LOW
        : held < 1 ? EXOTIC_RESULT.NO_BLUEPRINT
          : credits < labour ? EXOTIC_RESULT.INSUFFICIENT_CREDITS
            : EXOTIC_RESULT.OK;
  return {
    part,
    result,
    labour: EXOTIC_PRICED_RESULTS.includes(result) ? labour : 0,
    attributesAfter: toLoadout(ship.id, withExotic(ship.components, part), ship.passengersAboard, ship.traits, ship.crew).ship_attributes
  };
}

/** `ExoticWorkQuote` of every component the ship carries, in ComponentType order. */
export const exoticQuotes = ({ ship, ...context }) => BY_TYPE_NUMBER
  .filter((type) => fittedPart(ship.components, type).tier > 0)
  .map((type) => {
    const { part, result, labour, attributesAfter } = exoticWork({ ship, type, ...context });
    return {
      component_type: componentTypeName(type),
      tier: part.tier,
      quality: `QUALITY_GRADE_${part.quality}`,
      result,
      labour_credits: labour,
      ...(attributesAfter && { attributes_after: attributesAfter })
    };
  });

/**
 * Inside a transaction holding the pilot's lock, for a `work` (exoticWork) that is OK: charges the labour, takes one
 * blueprint and makes the part exotic, together. It does not repair it. Returns false, having changed nothing, when
 * the balance no longer covers the labour.
 */
export async function doExoticWork(tx, playerId, ship, { part, labour }) {
  const paid = await changeCredits(tx, playerId, -labour, { reason: CREDIT_REASONS.EXOTIC_WORK, referenceId: part.type });
  if (paid === null) return false;
  // The pilot's lock holds the count the quote read; a miss here rolls the charge back with the transaction.
  if (!await useBlueprint(tx, playerId)) throw new Error('The exotic blueprint was gone under the pilot\'s lock.');
  await tx.shipComponentRecord.upsert({
    where: { spaceshipId_type: { spaceshipId: ship.id, type: part.type } },
    update: { quality: EXOTIC_QUALITY },
    create: { spaceshipId: ship.id, type: part.type, tier: part.tier, quality: EXOTIC_QUALITY }
  });
  return true;
}
