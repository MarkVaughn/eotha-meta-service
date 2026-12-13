// Refining rules (eotha-contracts 1.53.0 "Purity, extraction and refiners"). Which docks have a refiner and its yield are
// the engine's alone, signed in the docked receipt; the jobs are this service's (src/routes/game/refine.js).

// The metal each moon regolith refines into. Every other mined resource refines into itself.
export const REGOLITH_METALS = Object.freeze({
  REGOLITH_IRON: 'IRON',
  REGOLITH_ALUMINUM: 'ALUMINUM',
  REGOLITH_TITANIUM: 'TITANIUM',
  REGOLITH_SILICON: 'SILICON'
});

// The purity refined output comes out at, in basis points: metal from moon regolith, and ore that was refined already
// being something better than regolith. Refining never lowers a purity.
export const REFINED_REGOLITH_PURITY_BP = 8_500;
export const REFINED_ORE_PURITY_BP = 9_700;

// A job takes 30 s and costs 1 credit per m3 (1000 units_milli) of raw input.
export const REFINE_MS_PER_UNIT_MILLI = 30;
export const REFINE_FEE_CREDITS_PER_M3 = 1;
