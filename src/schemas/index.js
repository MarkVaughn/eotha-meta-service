import * as shared from './shared.js';
import * as auth from './auth.js';
import * as ship from './ship.js';
import * as crew from './crew.js';
import * as captain from './captain.js';
import * as captainRetirement from './captain-retirement.js';
import * as onboarding from './onboarding.js';
import * as dock from './dock.js';
import * as undock from './undock.js';

// Every schema with an $id, referenced from route schemas as { $ref: '<id>#' }. Each group module lists its own in
// `schemas`; none may repeat an id.
export const sharedSchemas = [shared, auth, ship, crew, captain, captainRetirement, onboarding, dock, undock]
  .flatMap((module) => module.schemas);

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
