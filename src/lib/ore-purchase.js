// Buying the ore a destitute dock offers (eotha-contracts "Destitute ore offers"). The offer, its price included, is the
// engine's alone, signed in the docked receipt for one pilot; no talent, quirk or crew perk changes what it costs.
import { CUSTOMS_STATUS } from '../config/regulation.js';

// ceil(price_millicredits_per_m3 * units_milli / 1 000 000) credits, computed exactly.
export const orePriceCredits = (offer, unitsMilli) =>
  Number((BigInt(offer.priceMillicreditsPerM3) * BigInt(unitsMilli) + 999_999n) / 1_000_000n);

// The stored lot a purchase of `unitsMilli` of `offer` stows, stamped with the provenance of the dock of `receipt`.
export const boughtLot = (offer, unitsMilli, receipt) => ({
  resource_type: offer.resourceType,
  units_milli: unitsMilli,
  grade: offer.grade,
  purity_bp: offer.purityBp,
  origin_system_h3: receipt.systemH3,
  origin_faction_id: receipt.controllingFactionId || 'independent',
  customs_status: CUSTOMS_STATUS.DOMESTIC_OR_FREE
});
