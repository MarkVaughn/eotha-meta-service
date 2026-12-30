import { TRADE_RESOURCES, UNIT_PRICES, MAX_TRADE_QUANTITY } from '../../config/trade.js';
import { CREDIT_REASONS, changeCredits } from '../../lib/credits.js';
import { lockPilot } from '../../lib/pilot-lock.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { pricesResponses, creditsResponses, tradesResponses, sellResponses } from '../../schemas/trade.js';
import { SECURITY } from '../../schemas/shared.js';

const STOCK_FIELDS = { METAL: 'metalStock', GAS: 'gasStock' };

const sellSchema = {
  tags: ['trade'],
  summary: 'Sell harbor stock',
  description: 'Sells metal or gas from the pilot\'s harbor stock at the harbor\'s unit price. The stock, the sale record and the credits change together. Refused when the pilot has no harbor (404) or the stock does not cover the sale (409, with what is available).',
  security: SECURITY,
  response: sellResponses,
  body: {
    type: 'object',
    required: ['resource', 'quantity'],
    properties: {
      resource: { type: 'string', enum: TRADE_RESOURCES },
      quantity: { type: 'integer', minimum: 1, maximum: MAX_TRADE_QUANTITY }
    }
  }
};

const pricesSchema = {
  tags: ['trade'],
  summary: 'Harbor unit prices',
  description: 'What the harbor pays for a unit of each resource it buys.',
  security: SECURITY,
  response: pricesResponses
};

const creditsSchema = {
  tags: ['trade'],
  summary: 'The pilot\'s balance',
  description: 'The pilot\'s credit balance.',
  security: SECURITY,
  response: creditsResponses
};

const tradesSchema = {
  tags: ['trade'],
  summary: 'Recent harbor sales',
  description: 'The pilot\'s last 50 harbor sales, newest first.',
  security: SECURITY,
  response: tradesResponses
};

export default async function tradeRoutes(fastify, opts) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;

  fastify.addHook('onRequest', fastify.authenticate);

  fastify.get('/prices', { schema: pricesSchema, config: { docked: 'none' } }, async () => ({ prices: UNIT_PRICES }));

  fastify.get('/credits', { schema: creditsSchema, config: { docked: 'none' } }, async (request) => {
    const playerId = request.user.sub;
    const player = await prisma.player.findUnique({ where: { id: playerId }, select: { credits: true } });
    return { credits: player?.credits ?? 0 };
  });

  fastify.get('/trades', { schema: tradesSchema, config: { docked: 'none' } }, async (request) => {
    const playerId = request.user.sub;
    const trades = await prisma.tradeTransaction.findMany({
      where: { playerId },
      orderBy: { createdAt: 'desc' },
      take: 50
    });
    return { trades };
  });

  // Sell minerals from the pilot's harbor stock; records the transaction and credits the pilot.
  // Stock decrement, trade record and credit increment commit or roll back together.
  fastify.post('/trade/sell', { schema: sellSchema, config: { docked: 'none' } }, async (request, reply) => {
    const playerId = request.user.sub;
    const { resource, quantity } = request.body;
    const unitPrice = UNIT_PRICES[resource];
    const total = unitPrice * quantity;
    const stockField = STOCK_FIELDS[resource];

    const result = await prisma.$transaction(async (tx) => {
      // The harbor row is written before the player's, the reverse of a player reset: the lock keeps them apart.
      await lockPilot(tx, playerId);
      // Guarded decrement: only succeeds while the stored stock still covers the sale.
      const { count } = await tx.spaceHarbor.updateMany({
        where: { playerId, [stockField]: { gte: quantity } },
        data: { [stockField]: { decrement: quantity } }
      });
      if (count !== 1) {
        const harbor = await tx.spaceHarbor.findUnique({ where: { playerId }, select: { [stockField]: true } });
        return harbor ? { insufficient: harbor[stockField] } : { missing: true };
      }
      const trade = await tx.tradeTransaction.create({ data: { playerId, resource, quantity, unitPrice, total } });
      const credits = await changeCredits(tx, playerId, total, { reason: CREDIT_REASONS.TRADE_SALE, referenceId: trade.id });
      return { trade, credits };
    });

    if (result.missing) return reply.code(404).send({ error: 'Space harbor not found.' });
    if (result.insufficient !== undefined) {
      return reply.code(409).send({
        error: `Insufficient ${resource} stock at harbor.`,
        available: result.insufficient
      });
    }
    return { trade: result.trade, credits: result.credits };
  });
}
