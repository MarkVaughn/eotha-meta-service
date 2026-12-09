import { BERTH_FEE_CREDITS } from '../../config/docking.js';
import { berthView, chargesBerth, coveringBerth } from '../../lib/berth.js';
import { stationLockoutRefusal } from '../../lib/customs.js';
import { DOCKED_ENTITY_ID_PATTERN, dockedReceiptRefusal, dockedReceiptSchema } from '../../lib/docked-receipt.js';
import { lockPilot } from '../../lib/ship.js';

// `dockedReceipt` is optional in the schema on purpose: its absence is answered with the coded 403
// `docked_receipt_required` rather than a generic schema 400. `stationId`, when sent, is the dock the client believes
// the ship is at; a receipt from any other dock is refused.
const berthSchema = {
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      stationId: { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN },
      dockedReceipt: dockedReceiptSchema
    }
  }
};

class BerthRefused extends Error {
  constructor(status, body) {
    super(body.code);
    this.status = status;
    this.body = body;
  }
}

export default async function dockRoutes(fastify) {
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  // The refusal of a request whose docked receipt does not prove the pilot is docked now at the `stationId` it may
  // name, as `[status, body]`, or null. Stateless apart from the lockout read, so a refusal changes nothing.
  async function dockedRefusal(request, nowMs) {
    const { stationId, dockedReceipt } = request.body;
    if (!dockedReceipt) {
      return [403, { error: 'The berth needs a current docked receipt from the engine.', code: 'docked_receipt_required' }];
    }
    const refused = dockedReceiptRefusal(dockedReceipt, { pilotId: request.user.sub, publicKey: fastify.claimKey.key, nowMs, log: request.log });
    if (refused) return [403, refused];
    if (stationId !== undefined && stationId !== dockedReceipt.dockedEntityId) {
      return [403, { error: 'The docked receipt is for a different station.', code: 'docked_receipt_wrong_station' }];
    }
    const lockout = await stationLockoutRefusal(prisma, request.user.sub, dockedReceipt.dockedEntityId, nowMs);
    return lockout ? [403, lockout] : null;
  }

  const balanceOf = async (db, playerId) => (await db.player.findUnique({ where: { id: playerId }, select: { credits: true } }))?.credits ?? 0;

  // Whether the docking the receipt vouches for owes a berth fee, and whether it is paid: `berth_required` is false at
  // every dock but the guild shipyard; `paid` is true when the docking needs no berth or a payment covers it, `berth`
  // being that payment. Changes nothing.
  fastify.post('/dock/berth/status', { schema: berthSchema, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const refused = await dockedRefusal(request, Date.now());
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const receipt = request.body.dockedReceipt;
    const required = chargesBerth(receipt);
    const covering = required ? await coveringBerth(prisma, playerId, receipt) : null;
    return {
      station_id: receipt.dockedEntityId,
      berth_required: required,
      fee_credits: required ? BERTH_FEE_CREDITS : 0,
      paid: !required || Boolean(covering),
      berth: covering ? berthView(covering) : null,
      credits: await balanceOf(prisma, playerId)
    };
  });

  // Pays the guild shipyard's berth fee for the docking the receipt vouches for (merc-shipyard design §4.3), all or
  // nothing: the balance never goes below zero. Once per docking: a docking a payment already covers (this one's, or
  // one made at the same yard within BERTH_REDOCK_GRACE_MS before it docked) is answered with that payment,
  // `replayed: true` and nothing charged.
  fastify.post('/dock/berth', { schema: berthSchema, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const refused = await dockedRefusal(request, Date.now());
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const receipt = request.body.dockedReceipt;
    if (!chargesBerth(receipt)) {
      return reply.code(409).send({ error: 'This dock charges no berth fee.', code: 'berth_not_required', station_id: receipt.dockedEntityId });
    }

    try {
      // The pilot's lock serialises the payment with every other spend of the pilot's, so one docking is never charged twice.
      const outcome = await prisma.$transaction(async (tx) => {
        await lockPilot(tx, playerId);
        const covering = await coveringBerth(tx, playerId, receipt);
        if (covering) return { row: covering, charged: 0, replayed: true };
        const { count } = await tx.player.updateMany({
          where: { id: playerId, credits: { gte: BERTH_FEE_CREDITS } },
          data: { credits: { decrement: BERTH_FEE_CREDITS } }
        });
        if (count !== 1) {
          throw new BerthRefused(402, {
            error: 'Not enough credits for the berth fee; fee_credits is its price.',
            code: 'insufficient_credits',
            fee_credits: BERTH_FEE_CREDITS,
            credits: await balanceOf(tx, playerId)
          });
        }
        const row = await tx.berthPayment.create({
          data: {
            playerId,
            stationId: receipt.dockedEntityId,
            dockedAtMs: BigInt(receipt.dockedAtMs),
            feeCredits: BERTH_FEE_CREDITS,
            paidAt: new Date()
          }
        });
        return { row, charged: BERTH_FEE_CREDITS, replayed: false };
      });
      return {
        success: true,
        station_id: receipt.dockedEntityId,
        fee_credits: BERTH_FEE_CREDITS,
        charged_credits: outcome.charged,
        replayed: outcome.replayed,
        berth: berthView(outcome.row),
        credits: await balanceOf(prisma, playerId)
      };
    } catch (error) {
      if (error instanceof BerthRefused) return reply.code(error.status).send(error.body);
      throw error;
    }
  });
}
