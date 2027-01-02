// The shellworld (eotha-contracts 1.88.0, README "Shellworld and the exotic grade"). The engine places it, runs the
// five shells, signs the one result and draws the core's 1 in 4 for a pilot who has cleared a core before. This service
// signs the week's run permit, records the run and gives the exotic blueprints (src/lib/shellworld.js).
import { ShellworldRunEnd } from '../lib/contracts/penalty/eotha/rtse/v1/expedition.js';

// A week starts Monday 00:00 UTC: floor((unix_ms - SHELLWORLD_WEEK_OFFSET_MS) / SHELLWORLD_WEEK_MS). The offset is the
// first Monday after the Unix epoch, which was a Thursday.
export const SHELLWORLD_WEEK_MS = 604_800_000;
export const SHELLWORLD_WEEK_OFFSET_MS = 345_600_000;

export const SHELLWORLD_SHELLS = 5;
export const SHELLWORLD_RUN_ID_BYTES = 16;

// The exotic blueprints a cleared core gives, when it gives any.
export const SHELLWORLD_CORE_BLUEPRINTS = 1;

// ShellworldRunEnd as a signed result states it. CORE_CLEARED is the end of a run that cleared every shell.
export const SHELLWORLD_END_CORE_CLEARED = ShellworldRunEnd.SHELLWORLD_RUN_END_CORE_CLEARED;
export const SHELLWORLD_RUN_ENDS = Object.freeze([
  ShellworldRunEnd.SHELLWORLD_RUN_END_WENT_HOME,
  SHELLWORLD_END_CORE_CLEARED,
  ShellworldRunEnd.SHELLWORLD_RUN_END_SHELL_FAILED,
  ShellworldRunEnd.SHELLWORLD_RUN_END_ABORTED
]);
