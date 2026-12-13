import { basePriceOf, isMinedResource } from '../config/cargo.js';
import { CUSTOMS_STATUS, exportTollBp, isClearableStatus } from '../config/regulation.js';
import { provenanceOf } from './cargo.js';

// The purity factor of a stored lot as the exact fraction `numerator / FACTOR_DENOMINATOR`. A mined resource follows the
// price curve f(p) = p * (1 + 1.5 * ((p - 0.5) / 0.5)^6), p = purity_bp / 10 000, linear below p = 0.5 (eotha-contracts
// 1.53.0, the engine's `purity_price_factor`); any other cargo is priced at p itself. With d = purity_bp - 5000,
// f = purity_bp * (2 * 5000^6 + 3 * d^6) / (10 000 * 2 * 5000^6).
const BEND = 2n * 5000n ** 6n;
const FACTOR_DENOMINATOR = 10_000n * BEND;
const factorNumerator = (lot) => {
  const bp = BigInt(lot.purity_bp);
  const d = isMinedResource(lot.resource_type) && bp > 5000n ? bp - 5000n : 0n;
  return bp * (BEND + 3n * d ** 6n);
};

// units * base_price * factor(purity) * (1 + grade * 0.2), the engine's `item_value`, of a stored lot as the exact
// fraction `numerator / VALUE_DENOMINATOR` credits: units_milli / 1000 * price * factor * (5 + grade) / 5.
const VALUE_DENOMINATOR = 1000n * FACTOR_DENOMINATOR * 5n;
const lotValueNumerator = (lot) =>
  BigInt(lot.units_milli) * BigInt(basePriceOf(lot.resource_type))
  * factorNumerator(lot) * BigInt(5 + lot.grade);

// `numerator / denominator` rounded half up.
const roundDiv = (numerator, denominator) => (2n * numerator + denominator) / (2n * denominator);

/**
 * What clearing the export of the ore in `lots` (a stored hold) costs at a dock in `systemH3`, whose system
 * `factionId` controls, for a pilot at `standing` flying `activeColors`. The toll clears the lots mined in that very
 * system under the faction that controls it whose status is one the toll clears (ore mined there legitimately, or
 * left undeclared; poached ore is not clearable); ore mined elsewhere, in free space, or already cleared is left
 * alone. It is a share (exportTollBp) of the baseline market value of the cleared ore, the sum of each lot's
 * `item_value` rounded once.
 *
 * Returns `{ lots, cleared, valueCredits, tollBp, tollCredits }`: `lots` the hold with the cleared ones marked
 * EXPORT_CLEARED, `cleared` how many lots that was. `cleared` is 0 and `lots` the hold itself when nothing qualifies.
 */
export function planExportClearance(lots, { systemH3, factionId, standing, activeColors }) {
  const clears = (lot) => {
    const origin = provenanceOf(lot);
    return origin.originSystemH3 === systemH3 && origin.originFactionId === factionId && isClearableStatus(origin.customsStatus);
  };
  const tollBp = exportTollBp(standing, factionId, activeColors);
  const numerator = lots.filter(clears).reduce((sum, lot) => sum + lotValueNumerator(lot), 0n);
  const cleared = lots.filter(clears).length;
  return {
    lots: lots.map((lot) => (clears(lot) ? { ...lot, customs_status: CUSTOMS_STATUS.EXPORT_CLEARED } : lot)),
    cleared,
    valueCredits: Number(roundDiv(numerator, VALUE_DENOMINATOR)),
    tollBp,
    tollCredits: Number(roundDiv(numerator * BigInt(tollBp), VALUE_DENOMINATOR * 10_000n))
  };
}
