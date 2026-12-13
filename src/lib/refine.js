import {
  REFINED_ORE_PURITY_BP,
  REFINED_REGOLITH_PURITY_BP,
  REFINE_FEE_CREDITS_PER_M3,
  REFINE_MS_PER_UNIT_MILLI,
  REGOLITH_METALS
} from '../config/refine.js';
import { provenanceOf } from './cargo.js';

// What one stored lot refines into at a refiner of yield `yieldBp`, or null when refining it gains nothing: it is
// already as pure as refined ore, or its output rounds to nothing. The output is round half up(units_milli * yield *
// purity), and keeps the lot's grade and provenance, so refining changes neither where ore is from nor its customs status.
function refinedLot(lot, yieldBp) {
  const metal = Object.hasOwn(REGOLITH_METALS, lot.resource_type) ? REGOLITH_METALS[lot.resource_type] : null;
  if (!metal && lot.purity_bp >= REFINED_ORE_PURITY_BP) return null;
  const numerator = BigInt(lot.units_milli) * BigInt(yieldBp) * BigInt(lot.purity_bp);
  const unitsMilli = Number((numerator + 50_000_000n) / 100_000_000n);
  if (unitsMilli === 0) return null;
  return {
    ...lot,
    resource_type: metal ?? lot.resource_type,
    units_milli: unitsMilli,
    purity_bp: metal ? Math.max(REFINED_REGOLITH_PURITY_BP, lot.purity_bp) : REFINED_ORE_PURITY_BP
  };
}

const sameStack = (a, b) => {
  const [from, to] = [provenanceOf(a), provenanceOf(b)];
  return a.resource_type === b.resource_type && a.grade === b.grade && a.purity_bp === b.purity_bp
    && from.originSystemH3 === to.originSystemH3 && from.originFactionId === to.originFactionId
    && from.customsStatus === to.customsStatus;
};

// `hold` with `added` stowed in it as the engine stows: merged into a lot of the same type, grade, purity and
// provenance, else as a new one. Both are stored lots; neither is changed.
export function mergeLots(hold, added) {
  const merged = hold.map((lot) => ({ ...lot }));
  for (const lot of added) {
    const into = merged.find((other) => sameStack(other, lot));
    if (into) into.units_milli += lot.units_milli;
    else merged.push({ ...lot });
  }
  return merged;
}

/**
 * What dropping the lots of `resourceTypes` in the stored hold `lots` off at a refiner of yield `yieldBp` does: every
 * such lot that refining improves leaves the hold, whole. Returns `{ remaining, inputs, outputs, feeCredits,
 * durationMs }`, with no `inputs` when nothing qualifies. The fee and the time follow the raw volume taken.
 */
export function planRefine(lots, resourceTypes, yieldBp) {
  const remaining = [];
  const inputs = [];
  const outputs = [];
  for (const lot of lots) {
    const output = resourceTypes.includes(lot.resource_type) ? refinedLot(lot, yieldBp) : null;
    if (!output) {
      remaining.push(lot);
      continue;
    }
    inputs.push(lot);
    outputs.push(output);
  }
  const rawUnitsMilli = inputs.reduce((sum, lot) => sum + lot.units_milli, 0);
  return {
    remaining,
    inputs,
    outputs: mergeLots([], outputs),
    feeCredits: Math.ceil((rawUnitsMilli * REFINE_FEE_CREDITS_PER_M3) / 1000),
    durationMs: rawUnitsMilli * REFINE_MS_PER_UNIT_MILLI
  };
}
