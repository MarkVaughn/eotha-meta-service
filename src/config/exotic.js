// What an exotic blueprint's quote and work routes answer (eotha-contracts 1.88.0, meta/v1/exotic.proto). The grade
// itself, its effects and its labour are in src/config/outfitting.js.

// eotha.meta.v1.ExoticWorkResult by name, in the order they are decided: the first that applies is sent.
export const EXOTIC_RESULT = Object.freeze(Object.fromEntries([
  'OK', 'NOT_FITTED', 'NO_EFFECT', 'DOCK_CANNOT', 'TERMINAL_BARRED', 'STANDING_TOO_LOW', 'NO_BLUEPRINT', 'INSUFFICIENT_CREDITS'
].map((name) => [name, `EXOTIC_WORK_RESULT_${name}`])));

// The results whose answer states the labour: those where the dock could do the work.
export const EXOTIC_PRICED_RESULTS = Object.freeze([EXOTIC_RESULT.OK, EXOTIC_RESULT.NO_BLUEPRINT, EXOTIC_RESULT.INSUFFICIENT_CREDITS]);
