import * as shared from './shared.js';
import * as auth from './auth.js';
import * as ship from './ship.js';
import * as crew from './crew.js';
import * as captain from './captain.js';
import * as captainRetirement from './captain-retirement.js';
import * as onboarding from './onboarding.js';
import * as dock from './dock.js';
import * as undock from './undock.js';
import * as common from './common.js';
import * as session from './session.js';
import * as trade from './trade.js';
import * as missions from './missions.js';
import * as charts from './charts.js';
import * as cargo from './cargo.js';
import * as refine from './refine.js';
import * as npc from './npc.js';
import * as factions from './factions.js';
import * as expeditions from './expeditions.js';
import * as combat from './combat.js';
import * as intel from './intel.js';
import * as customs from './customs.js';
import * as megastructures from './megastructures.js';
import * as casino from './casino.js';
import * as longTable from './long-table.js';
import * as exotic from './exotic.js';

// Every schema with an $id, referenced from route schemas as { $ref: '<id>#' }. Each group module lists its own in
// `schemas`; none may repeat an id.
export const sharedSchemas = [
  shared, common, auth, ship, crew, captain, captainRetirement, onboarding, dock, undock, session, trade, missions, charts, cargo, refine,
  npc, factions, expeditions, combat, intel, customs, megastructures, casino, longTable, exotic
].flatMap((module) => module.schemas);

/**
 * Registers sharedSchemas on `fastify`, those it does not already have (a child instance inherits its parent's). app.js
 * calls it on the root before any route, which is where the OpenAPI document collects them; a route plugin calls it too,
 * so a server built from that plugin alone (a test's) resolves the same references.
 */
export function addSharedSchemas(fastify) {
  for (const schema of sharedSchemas) {
    if (!fastify.getSchema(schema.$id)) fastify.addSchema(schema);
  }
}
