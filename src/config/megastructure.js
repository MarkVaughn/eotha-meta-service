// Megastructure trails (eotha-contracts 1.87.0, README "Megastructures and the casino ringworld"). The engine places the
// structures and draws every clue; this service keeps one trail per pilot and structure, and pays for the arrival that
// closes one (src/lib/megastructure-trail.js). The chance of a clue is the engine's and is signed on each rumour.
import { MegastructureKind } from '../lib/contracts/penalty/eotha/common/v1/sector.js';
import { MegastructureTrailEvent } from '../lib/contracts/penalty/eotha/rtse/v1/megastructure.js';

export const MEGASTRUCTURE_KINDS = Object.freeze([
  MegastructureKind.MEGASTRUCTURE_KIND_CASINO_RINGWORLD,
  MegastructureKind.MEGASTRUCTURE_KIND_DYSON_SWARM,
  MegastructureKind.MEGASTRUCTURE_KIND_SHELLWORLD,
  MegastructureKind.MEGASTRUCTURE_KIND_ONEILL_CYLINDER,
  MegastructureKind.MEGASTRUCTURE_KIND_LISTENER
]);

export const TRAIL_EVENT = Object.freeze({
  RUMOUR: MegastructureTrailEvent.MEGASTRUCTURE_TRAIL_EVENT_RUMOUR,
  EVIDENCE: MegastructureTrailEvent.MEGASTRUCTURE_TRAIL_EVENT_EVIDENCE,
  NO_EVIDENCE: MegastructureTrailEvent.MEGASTRUCTURE_TRAIL_EVENT_NO_EVIDENCE,
  BEARING: MegastructureTrailEvent.MEGASTRUCTURE_TRAIL_EVENT_BEARING,
  LOCATED: MegastructureTrailEvent.MEGASTRUCTURE_TRAIL_EVENT_LOCATED,
  ARRIVED: MegastructureTrailEvent.MEGASTRUCTURE_TRAIL_EVENT_ARRIVED
});

// The source_ref of a clue a finished passage mission gave: this and the mission id.
export const MISSION_SOURCE_PREFIX = 'mission-';

// The most lines a trail keeps, each from another system, the oldest first.
export const MAX_TRAIL_BEARINGS = 2;

// What closing a trail pays, once per pilot and structure: the credits, and the captain XP of an ordinary mission (a two
// berth passage two systems out, MISSION_XP in src/config/captain.js).
export const ARRIVAL_REWARD_CREDITS = 1000;
export const ARRIVAL_CAPTAIN_XP = 200;

// The most entries of the `megastructure_trails` and `megastructures_found` session claims, each.
export const MAX_TRAIL_CLAIM_ENTRIES = 256;
