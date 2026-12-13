// Cargo lease rules. The hold itself, its lots and their prices are the engine's: it signs every
// change (`src/lib/cargo.js`), and this service only stores the newest hold the fencing rule admits.
import commodities from '../lib/contracts/commodities.json' with { type: 'json' };

// Most lots a signed hold may carry (the engine's CARGO_MAX_LOTS), which keeps a lease token small
// enough for the WebSocket query string.
export const CARGO_MAX_LOTS = 32;

// Credits per m3 of grade 0 cargo at a price factor of 1 (or per unit of trade goods) by resource type, from the
// contracts' commodities.json, the one source of base prices (the engine prices from the same file), then what away
// teams recover, which it does not list (the engine's `listed_price`); anything else sells at the default. Only the
// export toll reads it, to value cargo at baseline market price; a sale itself is priced and signed by the engine.
export const DEFAULT_ORE_BASE_PRICE = 10;
const AWAY_TEAM_BASE_PRICES = Object.freeze({
  XENON_ISOTOPE: 120,
  CONTRABAND_ARMS: 170,
  CONTRABAND_SYNDICATE: 180,
  BIO_SPECIMEN: 220,
  BLACK_SITE_DATA: 240,
  PRECURSOR_ARTIFACT: 250
});
const listed = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined);
export const basePriceOf = (resourceType) =>
  listed(commodities, resourceType)?.base_price ?? listed(AWAY_TEAM_BASE_PRICES, resourceType) ?? DEFAULT_ORE_BASE_PRICE;

// The categories of commodities.json that are mined resources (the engine's `MINED_CATEGORIES`): belt and ring ore,
// what drifting bodies and moons yield, and the metals refined from moon regolith. A mined resource is priced by the
// purity curve (src/lib/export-toll.js) and can be refined (src/lib/refine.js); trade goods and what away teams recover
// are neither, unless what they recovered is itself one of these.
export const MINED_CATEGORIES = Object.freeze([
  'MINED_ORE', 'METEOROID_ORE', 'COMET_VOLATILE', 'MOON_REGOLITH', 'REFINED_METAL'
]);
export const isMinedResource = (resourceType) => MINED_CATEGORIES.includes(listed(commodities, resourceType)?.category);

// The commodities that are liquids, and the lowest CARGO tier with the tanks to hold them.
export const LIQUID_RESOURCE_TYPES = Object.freeze(
  Object.keys(commodities).filter((type) => commodities[type].category === 'COMET_VOLATILE')
);
export const LIQUID_STORAGE_MIN_CARGO_TIER = 2;
