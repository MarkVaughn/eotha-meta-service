// Regulated mining and ore trade (Factions stage F5, design-factions §7): the standing tiers, what a mining
// permit costs, the export toll, the amnesty on poached ore sold at home and the reputation domestic ore earns.
// Pure data and functions; the database side is src/lib/mining-permits.js, src/lib/export-toll.js and
// src/lib/domestic-sale.js. The engine owns where the pilot is and what the ore is; the meta-service owns the wallet.
import { rivalFaction } from './factions.js';

// --- Standing tiers ---------------------------------------------------------------------------------------

// The seven tiers of a standing with a faction, best first, each from its `min` standing up. Mirrors the engine's
// `standing_inspect_mult` bands (eotha-rtse `customs.rs`).
export const STANDING_TIERS = Object.freeze([
  Object.freeze({ id: 'PARAGON', min: 800 }),
  Object.freeze({ id: 'TRUSTED', min: 450 }),
  Object.freeze({ id: 'FRIENDLY', min: 150 }),
  Object.freeze({ id: 'NEUTRAL', min: -149 }),
  Object.freeze({ id: 'UNFRIENDLY', min: -499 }),
  Object.freeze({ id: 'HOSTILE', min: -749 }),
  Object.freeze({ id: 'NEMESIS', min: -Infinity })
]);

export const standingTier = (standing) => STANDING_TIERS.find((tier) => standing >= tier.min).id;

// A standing at or below this is Hostile: its faction refuses the pilot a permit, a docking code and a hail.
export const HOSTILE_STANDING_MAX = -500;

// --- Mining permits (§7.1) --------------------------------------------------------------------------------

// A permit lasts two hours (a docking code, the engine's, one).
export const MINING_PERMIT_TTL_MS = 2 * 60 * 60_000;

// What a permit costs by tier, in credits. A Trusted or better pilot, and one flying the faction's colors, is
// exempt (0); a Hostile or Nemesis pilot is not sold one (null).
export const MINING_PERMIT_COSTS = Object.freeze({
  PARAGON: 0, TRUSTED: 0, FRIENDLY: 150, NEUTRAL: 400, UNFRIENDLY: 900, HOSTILE: null, NEMESIS: null
});

// A hail receipt is relayed within this long of `issuedAtMs`; the future it may claim is the engine and
// meta-service clocks' disagreement (eotha-contracts StationHailReceipt: 60 s, 5 s of skew).
export const HAIL_RECEIPT_TTL_MS = 60_000;
export const HAIL_RECEIPT_MAX_SKEW_MS = 5_000;

// StationHailIntent.REQUEST_MINING_PERMIT, the one intent a receipt may be redeemed for here.
export const HAIL_INTENT_REQUEST_MINING_PERMIT = 2;

/**
 * The credits a mining permit with `factionId` costs a pilot at `standing` who flies `activeColors`, or null when
 * the faction will not sell the pilot one. Flying the faction's colors needs a standing of 500, so the colors
 * exemption is the Trusted one with a name; it is kept apart so a lowered colors threshold would still exempt.
 */
export function miningPermitCost(standing, factionId, activeColors) {
  if (activeColors != null && activeColors === factionId) return 0;
  return MINING_PERMIT_COSTS[standingTier(standing)];
}

// --- The mining violation (§7.2) --------------------------------------------------------------------------

// The reputation a Patrol Alert that filled costs with the faction governing the system, and how long the
// pilot's transponder stays flagged for a mandatory customs inspection at that faction's docks. It is the loss of one
// negative encounter with a faction's sentinels or customs (SENTINEL_ENCOUNTER_REPUTATION, below).
export const MINING_VIOLATION_REPUTATION = -10;
export const CUSTOMS_FLAG_MS = 60 * 60_000;
// A notice from further ahead than this of our clock is refused (it is signed by the engine; a clock this far
// out is a fault, not a notice). A notice never expires on a clock: its nonce is what makes it once-only.
export const MINING_VIOLATION_MAX_FUTURE_SKEW_MS = 60_000;

// --- Rival colors enforcement (eotha-contracts 1.43.0, "Rival colors enforcement") --------------------------

// What one negative encounter with a faction's sentinels or customs costs in standing with that faction, once: caught
// poaching (MINING_VIOLATION_REPUTATION), a boarding, a refused order or border challenge the engine could not fight
// over, a customs capture. One that becomes a fight costs 25 in all instead, which the engine signs into the fight's
// CombatOutcomeClaim (faction_rep_delta). Obeying a warning costs nothing.
export const SENTINEL_ENCOUNTER_REPUTATION = MINING_VIOLATION_REPUTATION;

// The fine for poaching while flying the rival's colors: three times the dearest permit, above any amnesty fee and any
// combat crime's fine. The engine signs it into a PatrolFineClaim (src/lib/patrol-fine.js); the amnesty charges it
// instead of the standing-based fee to a pilot flying the rival's colors.
export const RIVAL_COLORS_POACHING_FINE = 3 * MINING_PERMIT_COSTS.UNFRIENDLY;
// A claim from further ahead than this of our clock is refused, as a mining violation notice is. Its nonce, not a clock,
// makes it once-only.
export const PATROL_FINE_MAX_FUTURE_SKEW_MS = MINING_VIOLATION_MAX_FUTURE_SKEW_MS;

// --- Export toll (§7.3) -----------------------------------------------------------------------------------

// The share of ore's baseline market value paid to clear it for export from the faction's system, by tier, in
// basis points: 12% standard, 6% Friendly, 3% Trusted, none for a Paragon or a pilot flying the faction's colors.
export const EXPORT_TOLL_BP = Object.freeze({
  PARAGON: 0, TRUSTED: 300, FRIENDLY: 600, NEUTRAL: 1200, UNFRIENDLY: 1200, HOSTILE: 1200, NEMESIS: 1200
});

export function exportTollBp(standing, factionId, activeColors) {
  if (activeColors != null && activeColors === factionId) return 0;
  return EXPORT_TOLL_BP[standingTier(standing)];
}

// The customs statuses of a CargoLot (eotha-contracts `cargo.proto`). A lot stored before provenance has none ('').
export const CUSTOMS_STATUS = Object.freeze({
  DOMESTIC_OR_FREE: 'DOMESTIC_OR_FREE',
  PERMITTED_UNDECLARED_EXPORT: 'PERMITTED_UNDECLARED_EXPORT',
  EXPORT_CLEARED: 'EXPORT_CLEARED',
  UNLICENSED_POACHED: 'UNLICENSED_POACHED'
});
const KNOWN_STATUSES = new Set(['', ...Object.values(CUSTOMS_STATUS)]);

// The statuses the toll clears: ore legitimately mined in the system, which the engine stamps DOMESTIC_OR_FREE when
// the pilot holds a permit or an exemption, and ore that left it undeclared. Poached ore is not clearable; it meets
// the amnesty or seizure instead.
export const isClearableStatus = (status) =>
  status === CUSTOMS_STATUS.DOMESTIC_OR_FREE || status === CUSTOMS_STATUS.PERMITTED_UNDECLARED_EXPORT;

// Poached ore is what the engine calls UNLICENSED_POACHED, and, as the contract says, any status this service does
// not know: a reader that does not know a value treats the lot as it treats the strictest.
export const isPoachedStatus = (status) => status === CUSTOMS_STATUS.UNLICENSED_POACHED || !KNOWN_STATUSES.has(status);

// --- Domestic sales (§7.3) --------------------------------------------------------------------------------

// Domestic ore (mined in the system whose controlling faction owns the station it is sold at, under a permit or
// with an exemption) earns one reputation point per 50 units sold, at most 6 a sale. The part of 50 units a sale
// leaves over is kept in PlayerReputation.domesticOreRemainder, in milli-units.
export const DOMESTIC_ORE_UNITS_PER_REPUTATION = 50;
export const DOMESTIC_ORE_MILLI_PER_REPUTATION = DOMESTIC_ORE_UNITS_PER_REPUTATION * 1000;
export const DOMESTIC_ORE_MAX_REPUTATION_PER_SALE = 6;

// The amnesty: poached ore sold at home is not seized; twice the permit it should have had, plus this late surcharge
// (in basis points) on the permit's price, comes off the sale's proceeds, never more than the proceeds. Settling late
// therefore always costs more than buying the permit up front.
export const AMNESTY_PERMIT_MULTIPLIER = 2;
export const AMNESTY_SURCHARGE_BP = 1000;
// A pilot whose standing is denied a permit (Hostile, Nemesis) pays the dearest permit's price. A pilot flying the
// rival's colors pays RIVAL_COLORS_POACHING_FINE instead, whatever its standing.
export const AMNESTY_DENIED_TIER_COST = MINING_PERMIT_COSTS.UNFRIENDLY;

/** The fee the amnesty asks of a pilot at `standing` flying `activeColors` before the proceeds cap, in credits. */
export function amnestyFee(standing, factionId, activeColors) {
  if (activeColors != null && activeColors === rivalFaction(factionId)) return RIVAL_COLORS_POACHING_FINE;
  const permit = miningPermitCost(standing, factionId, activeColors) ?? AMNESTY_DENIED_TIER_COST;
  return permit * AMNESTY_PERMIT_MULTIPLIER + Math.ceil(permit * AMNESTY_SURCHARGE_BP / 10_000);
}
