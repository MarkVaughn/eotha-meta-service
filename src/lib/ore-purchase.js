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

// The functions below run inside a transaction holding the pilot's lock. Bought ore is told apart by amount, per
// resource type, not by lot: refining and selling keep the type.

export const recordBoughtOre = (tx, playerId, lot) =>
  tx.boughtOre.upsert({
    where: { playerId_resourceType: { playerId, resourceType: lot.resource_type } },
    update: { unitsMilli: { increment: lot.units_milli } },
    create: { playerId, resourceType: lot.resource_type, unitsMilli: lot.units_milli }
  });

/** The units of each resource type in stored `lots` beyond what the pilot ever bought of it. */
export async function unboughtUnits(tx, playerId, lots) {
  const units = new Map();
  for (const lot of lots) units.set(lot.resource_type, (units.get(lot.resource_type) ?? 0) + lot.units_milli);
  for (const row of await tx.boughtOre.findMany({ where: { playerId } })) {
    if (units.has(row.resourceType)) units.set(row.resourceType, Math.max(0, units.get(row.resourceType) - Number(row.unitsMilli)));
  }
  return units;
}

/**
 * How many milli-units of the signed `lots` being sold (camelCase) earn reputation: all but the bought ore not yet
 * left out of an earlier sale, which is now.
 */
export async function withholdBoughtOre(tx, playerId, lots) {
  let earning = 0;
  const bought = new Map((await tx.boughtOre.findMany({ where: { playerId } }))
    .map((row) => [row.resourceType, Number(row.unitsMilli - row.withheldMilli)]));
  const withheld = new Map();
  for (const lot of lots) {
    const taken = Math.min(lot.unitsMilli, bought.get(lot.resourceType) ?? 0);
    if (taken > 0) {
      bought.set(lot.resourceType, bought.get(lot.resourceType) - taken);
      withheld.set(lot.resourceType, (withheld.get(lot.resourceType) ?? 0) + taken);
    }
    earning += lot.unitsMilli - taken;
  }
  for (const [resourceType, units] of withheld) {
    await tx.boughtOre.update({
      where: { playerId_resourceType: { playerId, resourceType } }, data: { withheldMilli: { increment: units } }
    });
  }
  return earning;
}
