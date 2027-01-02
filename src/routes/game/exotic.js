// Exotic blueprints (eotha-contracts 1.88.0, meta/v1/exotic.proto): what the pilot holds, what the dock can do with one
// and using it (src/lib/exotic.js).
import { SETTLEMENT_TRANSACTION } from '../../config/database.js';
import { COMPONENT_TYPES } from '../../config/components.js';
import { EXOTIC_RESULT } from '../../config/exotic.js';
import { dockStanding } from '../../lib/dock-standing.js';
import { dockedGateRefusal } from '../../lib/docked-gate.js';
import { dockedReceiptRefusal, dockedReceiptSchema } from '../../lib/docked-receipt.js';
import { blueprintsView, componentTypeName, doExoticWork, exoticQuotes, exoticWork } from '../../lib/exotic.js';
import { blueprintsHeld } from '../../lib/shellworld.js';
import { lockActiveShip, readActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import { blueprintResponses, quoteResponses, workResponses } from '../../schemas/exotic.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { SECURITY } from '../../schemas/shared.js';

const schema = (summary, description, response, body) => ({
  tags: ['ship'], summary, description, security: SECURITY, response, ...(body && { body })
});

// `dockedReceipt` is optional so its absence is answered with the coded 403, as the upgrade route answers it.
const quoteBody = {
  type: 'object',
  additionalProperties: false,
  properties: { dockedReceipt: dockedReceiptSchema }
};
const workBody = {
  type: 'object',
  additionalProperties: false,
  required: ['componentType'],
  properties: { dockedReceipt: dockedReceiptSchema, componentType: { type: 'string', enum: COMPONENT_TYPES.map(componentTypeName) } }
};

export default async function exoticRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  // The refusal of the request's docked receipt as `[status, body]`, as the upgrade route refuses it, or null.
  async function receiptRefusal(request) {
    const { dockedReceipt } = request.body ?? {};
    if (!dockedReceipt) {
      return [403, { error: 'Exotic work requires a docked receipt from the engine.', code: 'docked_receipt_required' }];
    }
    const refused = await dockedReceiptRefusal(dockedReceipt, {
      pilotId: request.user.sub, publicKey: fastify.claimKey.key, db: prisma, nowMs: Date.now(), log: request.log
    });
    if (refused) return [403, refused];
    return dockedGateRefusal(request, prisma, dockedReceipt);
  }

  // What exoticWork decides on, for `ship` at the dock of the request's receipt. `db` is the client or a transaction.
  async function workContext(db, playerId, ship, receipt) {
    const { credits } = await db.player.findUnique({ where: { id: playerId }, select: { credits: true } });
    return { ship, receipt, credits, held: await blueprintsHeld(db, playerId), terms: await dockStanding(db, playerId, receipt) };
  }

  fastify.get('/ship/exotic', {
    schema: schema('The pilot\'s exotic blueprints', 'How many the pilot holds and what one does. Changes nothing.', blueprintResponses),
    config: { docked: 'none' }
  }, async (request) => blueprintsView(await blueprintsHeld(prisma, request.user.sub)));

  fastify.post('/ship/exotic/quote', {
    schema: schema('Quote exotic work', 'Docked: what this dock can do with a blueprint for each fitted component, what the labour costs and the ship\'s attributes after. Changes nothing.', quoteResponses, quoteBody),
    config: { docked: 'gated' },
    preHandler: fastify.requireClaimKey
  }, async (request, reply) => {
    const refused = await receiptRefusal(request);
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const playerId = request.user.sub;
    const ship = await readActiveShip(prisma, request.user);
    const context = await workContext(prisma, playerId, ship, request.body.dockedReceipt);
    return { blueprints: blueprintsView(context.held), components: exoticQuotes(context) };
  });

  fastify.post('/ship/exotic', {
    schema: schema('Use an exotic blueprint', 'Docked: makes one fitted component exotic for the labour and one blueprint, together. Only the result OK changes anything; a repeat after it is answered NO_EFFECT and uses no second blueprint. The work does not repair the part.', workResponses, workBody),
    config: { docked: 'gated' },
    preHandler: fastify.requireClaimKey
  }, async (request, reply) => {
    const refused = await receiptRefusal(request);
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const playerId = request.user.sub;
    const { dockedReceipt, componentType } = request.body;
    const type = COMPONENT_TYPES.find((name) => componentTypeName(name) === componentType);

    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const work = exoticWork({ type, ...await workContext(tx, playerId, ship, dockedReceipt) });
      let { result } = work;
      if (result === EXOTIC_RESULT.OK && !await doExoticWork(tx, playerId, ship, work)) result = EXOTIC_RESULT.INSUFFICIENT_CREDITS;
      const components = await tx.shipComponentRecord.findMany({ where: { spaceshipId: ship.id } });
      const { credits } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
      return {
        result,
        charged: result === EXOTIC_RESULT.OK ? work.labour : 0,
        credits,
        held: await blueprintsHeld(tx, playerId),
        attributes: toLoadout(ship.id, components, ship.passengersAboard, ship.traits, ship.crew).ship_attributes,
        factions: ship.factions
      };
    }, SETTLEMENT_TRANSACTION);

    return {
      result: outcome.result,
      blueprints: blueprintsView(outcome.held),
      credits_charged: outcome.charged,
      credits: outcome.credits,
      attributes: outcome.attributes,
      ...(outcome.result === EXOTIC_RESULT.OK && { token: await reissueToken(fastify, request, outcome.attributes, outcome.factions) })
    };
  });
}
