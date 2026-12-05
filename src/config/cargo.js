// Cargo lease rules. The hold itself, its lots and their prices are the engine's: it signs every
// change (`src/lib/cargo.js`), and this service only stores the newest hold the fencing rule admits.
import commodities from '../lib/contracts/commodities.json' with { type: 'json' };

// Most lots a signed hold may carry (the engine's CARGO_MAX_LOTS), which keeps a lease token small
// enough for the WebSocket query string.
export const CARGO_MAX_LOTS = 32;

// Credits per m3 of pure grade 0 ore (or per unit of trade goods) by resource type, from the contracts' commodities.json, the one source of base
// prices (the engine prices from the same file); a resource it does not list sells at the default. Only the export toll
// reads it, to value ore at baseline market price; a sale itself is priced and signed by the engine.
export const DEFAULT_ORE_BASE_PRICE = 10;
export const basePriceOf = (resourceType) => commodities[resourceType]?.base_price ?? DEFAULT_ORE_BASE_PRICE;

// The commodities that are liquids, and the lowest CARGO tier with the tanks to hold them.
export const LIQUID_RESOURCE_TYPES = Object.freeze(
  Object.keys(commodities).filter((type) => commodities[type].category === 'COMET_VOLATILE')
);
export const LIQUID_STORAGE_MIN_CARGO_TIER = 2;
