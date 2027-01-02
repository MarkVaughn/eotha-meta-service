import Fastify from 'fastify';
import cors from '@fastify/cors';
import env from './config/env.js';
import { loggerOptions } from './config/logger.js';
import { appRateLimitOptions } from './config/rate-limit.js';
import { corsOrigin } from './lib/cors-origins.js';
import { errorHandler } from './lib/error-handler.js';
import { stopOnSignals } from './lib/shutdown.js';
import swagger from '@fastify/swagger';
import { swaggerOptions } from './config/openapi.js';
import { addSharedSchemas } from './schemas/index.js';
import rateLimitPlugin from './plugins/rate-limit.js';
import prismaPlugin from './plugins/prisma.js';
import prunePlugin from './plugins/prune.js';
import securityPlugin from './plugins/security.js';
import claimKeyPlugin from './plugins/claim-key.js';
import intelPlugin from './plugins/intel.js';
import attestationPlugin from './plugins/attestation.js';
import identityPlugin from './plugins/identity.js';
import internalWorkloadPlugin from './plugins/internal-workload.js';
import internalListenerPlugin from './plugins/internal-listener.js';
import territoryPlugin from './plugins/territory.js';
import dockedGatePlugin from './plugins/docked-gate.js';
import authRoutes from './routes/auth/index.js';
import jwksRoutes from './routes/jwks.js';
import gameRoutes from './routes/game/index.js';
import tradeRoutes from './routes/game/trade.js';
import missionsRoutes from './routes/game/missions.js';
import chartsRoutes from './routes/game/charts.js';
import cargoRoutes from './routes/game/cargo.js';
import refineRoutes from './routes/game/refine.js';
import npcRoutes from './routes/game/npc.js';
import captainRoutes from './routes/game/captain.js';
import crewRoutes from './routes/game/crew.js';
import captainRetirementRoutes from './routes/game/captain-retirement.js';
import factionsRoutes from './routes/game/factions.js';
import catalogRoutes from './routes/game/catalog.js';
import undockRoutes from './routes/game/undock.js';
import expeditionRoutes from './routes/game/expeditions.js';
import combatRoutes from './routes/game/combat.js';
import intelRoutes from './routes/game/intel.js';
import dockRoutes from './routes/game/dock.js';
import customsRoutes from './routes/game/customs.js';
import megastructureRoutes from './routes/game/megastructures.js';
import casinoRoutes from './routes/game/casino.js';
import longTableRoutes from './routes/game/long-table.js';
import exoticRoutes from './routes/game/exotic.js';
import onboardingRoutes from './routes/game/onboarding.js';
import shipRoutes from './routes/ship/index.js';
import rtseInternalRoutes from './routes/internal/rtse.js';
import rtseShipStateRoutes from './routes/internal/ship-state.js';
import { dockedReceiptTypeViolation } from './lib/docked-receipt.js';

const fastify = Fastify({
  logger: loggerOptions(env.NODE_ENV),
  // Behind a reverse proxy, request.ip is the client's address from X-Forwarded-For, believed only from these peers.
  trustProxy: env.TRUST_PROXY
});
// Before any route, so every plugin below inherits it.
fastify.setErrorHandler(errorHandler);

for (const contentType of ['application/protobuf', 'application/x-protobuf']) {
  fastify.addContentTypeParser(contentType, { parseAs: 'buffer' }, (request, body, done) => done(null, body));
}

// The OpenAPI document (openapi/meta-service.openapi.json): the plugin must come before any route, which it reads as it is
// registered, and the schemas the routes reference by id before the routes themselves.
await fastify.register(swagger, swaggerOptions);
addSharedSchemas(fastify);

// Register Plugins
await fastify.register(cors, {
  origin: corsOrigin({ corsOrigins: env.CORS_ORIGINS, nodeEnv: env.NODE_ENV, publicBaseUrl: env.BETTER_AUTH_URL })
});
// After CORS, so a browser can read a 429; before any route.
await fastify.register(rateLimitPlugin, appRateLimitOptions);
await fastify.register(prismaPlugin);
await fastify.register(prunePlugin);
await fastify.register(internalListenerPlugin);
await fastify.register(securityPlugin);
await fastify.register(claimKeyPlugin);
await fastify.register(internalWorkloadPlugin);
await fastify.register(intelPlugin);
await fastify.register(attestationPlugin);
await fastify.register(identityPlugin);
await fastify.register(territoryPlugin);
// Before any route: every route under /game and /ship must declare its docked class, or the server does not start.
await fastify.register(dockedGatePlugin);

// A `dockedReceipt` in any request body keeps the JSON types the contract fixes: the validator below would otherwise
// coerce a numeric string timestamp to a number. Runs before validation, so a mismatch is the same 400 an invalid body gets.
fastify.addHook('preValidation', async (request, reply) => {
  const violation = dockedReceiptTypeViolation(request.body);
  if (violation) {
    return reply.code(400).send({ statusCode: 400, code: 'FST_ERR_VALIDATION', error: 'Bad Request', message: violation });
  }
});

// Register Routes
await fastify.register(authRoutes, { prefix: '/auth' });
await fastify.register(jwksRoutes);
await fastify.register(gameRoutes, { prefix: '/game' });
await fastify.register(tradeRoutes, { prefix: '/game' });
await fastify.register(missionsRoutes, { prefix: '/game' });
await fastify.register(chartsRoutes, { prefix: '/game' });
await fastify.register(cargoRoutes, { prefix: '/game' });
await fastify.register(refineRoutes, { prefix: '/game' });
await fastify.register(npcRoutes, { prefix: '/game' });
await fastify.register(captainRoutes, { prefix: '/game' });
await fastify.register(captainRetirementRoutes, { prefix: '/game' });
await fastify.register(crewRoutes, { prefix: '/game' });
await fastify.register(factionsRoutes, { prefix: '/game' });
await fastify.register(catalogRoutes, { prefix: '/game' });
await fastify.register(undockRoutes, { prefix: '/game' });
await fastify.register(expeditionRoutes, { prefix: '/game' });
await fastify.register(combatRoutes, { prefix: '/game' });
await fastify.register(intelRoutes, { prefix: '/game' });
await fastify.register(dockRoutes, { prefix: '/game' });
await fastify.register(customsRoutes, { prefix: '/game' });
await fastify.register(megastructureRoutes, { prefix: '/game' });
await fastify.register(casinoRoutes, { prefix: '/game' });
await fastify.register(longTableRoutes, { prefix: '/game' });
await fastify.register(exoticRoutes, { prefix: '/game' });
await fastify.register(onboardingRoutes, { prefix: '/game' });
await fastify.register(shipRoutes, { prefix: '/ship' });
await fastify.register(rtseInternalRoutes, { prefix: '/internal/v1/rtse' });
await fastify.register(rtseShipStateRoutes, { prefix: '/internal/v1/rtse' });

// Health check endpoint
fastify.get('/health', {
  schema: { description: 'Reports that the process is reachable, without signing in. `version` is the release the server runs (RELEASE_TAG), left out when the deployment sets none.' }
}, async () => {
  return { status: 'healthy', service: 'eotha-meta-service', ...(env.RELEASE_TAG && { version: env.RELEASE_TAG }) };
});

// Health means the process is reachable; readiness means it can safely settle signed penalties.
fastify.get('/ready', async (request, reply) => {
  let database = false;
  try {
    await fastify.prisma.$queryRaw`SELECT 1`;
    database = true;
  } catch (err) {
    request.log.error(err, 'Readiness database check failed.');
  }
  const checks = {
    database,
    claim_key: Boolean(fastify.claimKey),
    internal_workload_credential: fastify.internalWorkloadReady
  };
  if (Object.values(checks).every(Boolean)) return { status: 'ready', checks };
  return reply.code(503).send({ status: 'not_ready', checks });
});

const start = async () => {
  try {
    const port = env.PORT || 3000;
    const host = env.HOST || '0.0.0.0';
    stopOnSignals(fastify);
    await fastify.listen({ port, host });
    fastify.log.info(`🌐 Eotha Meta Service listening on port ${port}`);
    if (fastify.listenInternal) {
      const { port: internalPort } = await fastify.listenInternal();
      fastify.log.info(`Internal routes are served on port ${internalPort} only.`);
    }
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

// Start server if executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
  start();
}

export default fastify;
