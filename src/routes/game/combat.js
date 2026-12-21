// Combat settlement relayed by the client (eotha-contracts 1.33.0, design 8.4): the engine signs the end of a fight as
// a CombatOutcomeClaim on ServerFrame.combat_result, and the client relays it here for the settlement summary and a
// refreshed token. The engine also delivers every claim that costs the pilot anything itself
// (POST /internal/v1/rtse/penalty-events); both share one transaction per nonce (src/lib/combat-settlement.js), so
// whichever arrives first settles the claim and this route answers a repeat with the summary first committed.
import env from '../../config/env.js';
import {
  claimFromJson,
  combatClaimProblem,
  settleCombatOutcome,
  verifyCombatOutcomeClaim
} from '../../lib/combat-settlement.js';
import { reissueToken, toLoadout } from '../../lib/ship.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { settleResponses } from '../../schemas/combat.js';
import { SECURITY } from '../../schemas/shared.js';

// `claim` is a CombatOutcomeClaim as camelCase proto-JSON; claimFromJson reads it field by field.
const settleSchema = {
  tags: ['combat'],
  summary: 'Settle a fight',
  description: 'Settles a combat outcome claim the engine signed and answers the settlement summary. A claim settled before is answered with its first summary (replayed true).',
  security: SECURITY,
  response: settleResponses,
  body: { type: 'object', required: ['claim'], properties: { claim: { type: 'object' } } }
};

const refusal = (status, error, code, extra = {}) => ({ status, body: { error, code, ...extra } });
const DISABLED = refusal(404, 'Combat is not enabled on this service.', 'combat_disabled');
const MALFORMED = refusal(400, 'The body does not hold a combat outcome claim.', 'combat_claim_malformed');
const INVALID = refusal(403, 'The combat outcome claim is not valid for this pilot.', 'combat_claim_invalid');

export default async function combatRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  const send = (reply, { status, body }) => reply.code(status).send(body);

  fastify.post('/combat/settle', { schema: settleSchema, config: { docked: 'none' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    if (!env.COMBAT_ENABLED) return send(reply, DISABLED);
    const claim = claimFromJson(request.body.claim);
    if (!claim) return send(reply, MALFORMED);
    if (claim.pilotId !== request.user.sub || !verifyCombatOutcomeClaim(claim, fastify.claimKey.key)) {
      return send(reply, INVALID);
    }
    const problem = combatClaimProblem(claim, Date.now());
    if (problem) return send(reply, refusal(403, 'The combat outcome claim can never be settled.', 'combat_claim_invalid', { problem }));

    const outcome = await settleCombatOutcome({ prisma, fastify, playerId: request.user.sub, claim });
    if (outcome.failure) return send(reply, outcome.failure);
    const { ship } = outcome;
    const { ship_attributes: shipAttributes } = toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
    return {
      ...outcome.ledger.summaryJson,
      credits: outcome.credits,
      replayed: outcome.replayed,
      token: await reissueToken(fastify, request, shipAttributes, ship.factions)
    };
  });
}
