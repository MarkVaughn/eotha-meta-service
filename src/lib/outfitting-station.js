import { DockClass, DockableKind, SecurityLevel, Wealth } from './contracts/penalty/eotha/common/v1/sector.js';
import { ComponentType, QualityGrade } from './contracts/penalty/eotha/common/v1/ship.js';
import { EXOTIC_QUALITY, UNSOLD_QUALITY_GRADES } from '../config/outfitting.js';

// The enum numbers this service knows, UNSPECIFIED excluded. A signed number outside these (a value a newer engine
// signs) is read as unknown, so it grants nothing that depends on it.
const KNOWN_DOCKABLE_KINDS = Object.freeze([
  DockableKind.DOCKABLE_KIND_RESEARCH,
  DockableKind.DOCKABLE_KIND_MINING,
  DockableKind.DOCKABLE_KIND_TRADING,
  DockableKind.DOCKABLE_KIND_COLONY,
  DockableKind.DOCKABLE_KIND_SHIPYARD,
  DockableKind.DOCKABLE_KIND_CASINO
]);
const KNOWN_WEALTHS = Object.freeze([
  Wealth.WEALTH_THRIVING,
  Wealth.WEALTH_COMFORTABLE,
  Wealth.WEALTH_STRUGGLING,
  Wealth.WEALTH_DESTITUTE
]);
// The security levels a low-security dock signs: LOW (a dock in a faction-controlled system that is not a high-security
// station) and NULL (a dock in an uncontrolled system). HIGH and UNSPECIFIED (unknown) are not low-security.
const LOW_SEC_LEVELS = Object.freeze([SecurityLevel.SECURITY_LEVEL_LOW, SecurityLevel.SECURITY_LEVEL_NULL]);

// The dock classes on the surface of a moon or planet.
const OUTPOST_CLASSES = Object.freeze([DockClass.DOCK_CLASS_MOON_OUTPOST, DockClass.DOCK_CLASS_PLANET_OUTPOST]);

// What the meta-service knows about the dock a pilot outfits at, read from the verified docked receipt: the engine
// signs the station id, its system cell, its governing faction, its outfitting catalog (see `upgradeStockRefusal`)
// and, since DockedReceipt V4 (eotha-contracts 1.40.0), its dock profile: `dockClass`, `dockableKind`, `wealth` and
// `securityLevel` as enum numbers. Routes ask `stationServices` rather than read the receipt, so tests replace a method
// here rather than the route. Every method takes a receipt `verifyDockedReceipt` has already accepted.
export const stationServices = {
  /**
   * Whether the dock `receipt` vouches for is an outpost on a moon or planet. An orbital or solar station (the guild
   * shipyard is signed as an orbital one) is not, and neither is a dock of unknown class.
   */
  isOutpost: (receipt) => OUTPOST_CLASSES.includes(receipt.dockClass),
  /** Whether the dock `receipt` vouches for is low-security (LOW or NULL), where a Hostile pilot can buy a black-market refit. */
  isLowSecDock: (receipt) => LOW_SEC_LEVELS.includes(receipt.securityLevel),
  /**
   * The `DockableKind` of the dock `receipt` vouches for, as the engine signed it. UNSPECIFIED (what the engine signs
   * for a dock it has no profile for) and any number this service does not know are UNSPECIFIED (unknown).
   */
  dockableKind: (receipt) => (KNOWN_DOCKABLE_KINDS.includes(receipt.dockableKind)
    ? receipt.dockableKind
    : DockableKind.DOCKABLE_KIND_UNSPECIFIED),
  /**
   * Whether a service that needs a dock kind (the infirmary, the lander stock) refuses a dock whose kind is unknown.
   * On: receipts carry the kind (since V4), so an unknown dock qualifies for nothing that depends on it.
   */
  requireKnownDockableKind: true,
  /**
   * The `Wealth` of the dock `receipt` vouches for, as the engine signed it. UNSPECIFIED and any number this service
   * does not know are WEALTH_UNSPECIFIED (unknown).
   */
  wealth: (receipt) => (KNOWN_WEALTHS.includes(receipt.wealth) ? receipt.wealth : Wealth.WEALTH_UNSPECIFIED),
  /**
   * Whether the dock `receipt` vouches for is a major shipyard: the mercenary guild's shipyard, which the engine signs
   * as `DOCKABLE_KIND_SHIPYARD` (eotha-contracts 1.44.0). No other dock is one.
   */
  isMajorShipyard: (receipt) => stationServices.dockableKind(receipt) === DockableKind.DOCKABLE_KIND_SHIPYARD
};

/**
 * Whether the dock `receipt` vouches for is a casino ringworld, which the engine signs as `DOCKABLE_KIND_CASINO`
 * (eotha-contracts 1.87.0): its workshop sells only the parts and tiers of its catalog (`upgradeStockRefusal`), its
 * berth is the casino's docking fee, and the casino's own services are bought only there.
 */
export const isCasinoDock = (receipt) => receipt.dockableKind === DockableKind.DOCKABLE_KIND_CASINO;

// --- Planetary Lander stock (away-team plan T-M2-3) ------------------------------------------------------

// The highest lander tier each kind of dock fits. The lander has three tiers, so 3 is the ceiling. A colony
// (which includes a faction citadel) fits all three; a major shipyard does too. The guild shipyard has no entry here:
// it is a major shipyard, so it fits tier 3 through `LANDER_SHIPYARD_MAX_TIER`.
const LANDER_MAX_TIER_BY_KIND = Object.freeze({
  [DockableKind.DOCKABLE_KIND_MINING]: 2,
  [DockableKind.DOCKABLE_KIND_RESEARCH]: 2,
  [DockableKind.DOCKABLE_KIND_TRADING]: 1,
  [DockableKind.DOCKABLE_KIND_COLONY]: 3
});
const LANDER_SHIPYARD_MAX_TIER = 3;

/**
 * Whether the dock is a free port that stocks Artisan landers: a trading dock in independent space (the receipt
 * names no controlling faction) whose populace is thriving.
 */
const isWealthyFreePort = (receipt, kind) => kind === DockableKind.DOCKABLE_KIND_TRADING
  && !receipt.controllingFactionId
  && stationServices.wealth(receipt) === Wealth.WEALTH_THRIVING;

/**
 * What the dock the docked `receipt` vouches for stocks in landers: `{ known, maxTier, artisan }`. A dock of
 * unknown kind has no profile: it stocks everything (the lander's own ceiling and every grade) unless
 * `stationServices.requireKnownDockableKind` is set, when it stocks nothing (`known: false`). The guild shipyard
 * stocks Artisan landers. No dock sells a grade of UNSOLD_QUALITY_GRADES.LANDER (Cheap): each sells the Basic one.
 */
export function landerStock(receipt) {
  const kind = stationServices.dockableKind(receipt);
  const majorShipyard = stationServices.isMajorShipyard(receipt);
  const maxTier = Math.max(LANDER_MAX_TIER_BY_KIND[kind] ?? 0, majorShipyard ? LANDER_SHIPYARD_MAX_TIER : 0);
  if (maxTier === 0 && kind === DockableKind.DOCKABLE_KIND_UNSPECIFIED) {
    return stationServices.requireKnownDockableKind
      ? { known: false, maxTier: 0, artisan: false }
      : { known: false, maxTier: LANDER_SHIPYARD_MAX_TIER, artisan: true };
  }
  return { known: true, maxTier, artisan: majorShipyard || isWealthyFreePort(receipt, kind) };
}

/**
 * The coded 403 body when the dock `receipt` does not stock a lander of `targetTier` and `qualityGrade`, or null
 * when it does.
 */
export function landerStockRefusal(receipt, { targetTier, qualityGrade }) {
  const stock = landerStock(receipt);
  if (!stock.known && stock.maxTier === 0) {
    return { error: 'This dock stocks no planetary landers.', code: 'lander_not_stocked', maxTier: 0 };
  }
  if (targetTier > stock.maxTier) {
    return {
      error: `This dock stocks planetary landers up to tier ${stock.maxTier}.`,
      code: 'lander_tier_not_stocked',
      maxTier: stock.maxTier
    };
  }
  if (qualityGrade === 'ARTISAN' && !stock.artisan) {
    return { error: 'This dock does not stock Artisan planetary landers.', code: 'lander_quality_not_stocked', qualityGrade };
  }
  if (UNSOLD_QUALITY_GRADES.LANDER.includes(qualityGrade)) {
    return { error: `No dock sells ${qualityGrade} grade planetary landers any more.`, code: 'lander_quality_not_stocked', qualityGrade };
  }
  return null;
}

// --- Hull and component stock (the receipt's signed outfitting catalog) -----------------------------------

/**
 * The coded 403 body when the dock the docked `receipt` vouches for does not stock a `componentType` (a
 * COMPONENT_TYPES name) of `targetTier` and `qualityGrade` (a QUALITY_GRADES name), or null when it does. Reads
 * only the engine-signed catalog: `outfittingStock` (the highest tier per component type, the hull included; a
 * type with no entry is not stocked), `stockedQualityMask` (bit n for QualityGrade n) and `artisanMaxTier` (the
 * tier Artisan work stops at, 0 for no cap of its own). The engine's catalog has no lander entry (landers have
 * their own stock, see `landerStockRefusal`), and tier 0 removes a part rather than buying one, so neither is
 * checked here. At a casino ringworld a lander is checked like any other purchase, and refused. No dock stocks
 * EXOTIC: the workshop of a dock that handles the type at the tier works on an exotic part, so its grades are not read.
 */
export function upgradeStockRefusal(receipt, { componentType, targetTier, qualityGrade }) {
  // A casino ringworld sells exactly what it lists, landers included.
  const casino = isCasinoDock(receipt);
  if (targetTier === 0 || (componentType === 'LANDER' && !casino)) return null;
  const entry = receipt.outfittingStock.find((e) => e.componentType === ComponentType[`COMPONENT_TYPE_${componentType}`]);
  if (!entry) {
    return { error: `This dock does not stock ${componentType} components.`, code: 'component_not_stocked', componentType, maxTier: 0 };
  }
  // At a casino ringworld `maxTier` is the only tier stocked (eotha-contracts 1.87.0).
  if (targetTier > entry.maxTier || (casino && targetTier !== entry.maxTier)) {
    return {
      error: casino
        ? `This dock stocks ${componentType} components of tier ${entry.maxTier} only.`
        : `This dock stocks ${componentType} components up to tier ${entry.maxTier}.`,
      code: 'tier_not_stocked',
      componentType,
      maxTier: entry.maxTier
    };
  }
  if (qualityGrade !== EXOTIC_QUALITY && !(receipt.stockedQualityMask & (1 << QualityGrade[`QUALITY_GRADE_${qualityGrade}`]))) {
    return { error: `This dock does not stock ${qualityGrade} grade components.`, code: 'quality_not_stocked', componentType, qualityGrade };
  }
  if (qualityGrade === 'ARTISAN' && receipt.artisanMaxTier > 0 && targetTier > receipt.artisanMaxTier) {
    return {
      error: `This dock stocks Artisan components up to tier ${receipt.artisanMaxTier}.`,
      code: 'quality_not_stocked',
      componentType,
      qualityGrade,
      artisanMaxTier: receipt.artisanMaxTier
    };
  }
  return null;
}

/**
 * The coded 403 body when the dock `receipt` vouches for does not sell a `componentType` of `targetTier` and
 * `qualityGrade`, or null: the lander by the lander stock (a casino ringworld's catalog apart), everything else by
 * the signed outfitting catalog.
 */
export const stockRefusal = (receipt, { componentType, targetTier, qualityGrade }) => (
  componentType === 'LANDER' && !isCasinoDock(receipt)
    ? landerStockRefusal(receipt, { targetTier, qualityGrade })
    : upgradeStockRefusal(receipt, { componentType, targetTier, qualityGrade })
);

/** Whether the workshop of the dock `receipt` vouches for handles a `componentType` at `tier`, whatever its grades. */
export const dockHandles = (receipt, componentType, tier) =>
  stockRefusal(receipt, { componentType, targetTier: tier, qualityGrade: EXOTIC_QUALITY }) === null;
