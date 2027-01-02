// The Long Table's routes (eotha-contracts 1.89.0, meta/v1/long_table.proto); the rules are src/lib/long-table-game.js and
// the record src/lib/long-table.js. Every route runs the hand's passed deadlines first, under the pilot's lock.
import { SETTLEMENT_TRANSACTION } from '../../config/database.js';
import { dockedGateRefusal } from '../../lib/docked-gate.js';
import { dockedReceiptRefusal, dockedReceiptSchema } from '../../lib/docked-receipt.js';
import { currentHand, leaveTable, longTableHouse, makeMove, sitDown, tableInfo, tableResponse } from '../../lib/long-table.js';
import { isCasinoDock } from '../../lib/outfitting-station.js';
import { lockPilot } from '../../lib/pilot-lock.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { handResponses, infoResponses, moveResponses, sitResponses } from '../../schemas/long-table.js';
import { SECURITY } from '../../schemas/shared.js';

const schema = (summary, description, response, body) => ({
  tags: ['casino'], summary, description, security: SECURITY, response, ...(body && { body })
});

const id = { type: 'string', maxLength: 64 };
const number = { type: 'integer', minimum: 0, maximum: 4_294_967_295 };
const body = (required, properties) => ({ type: 'object', additionalProperties: false, required, properties });

const infoBody = body(['dockedReceipt'], { dockedReceipt: dockedReceiptSchema });
const sitBody = body(['dockedReceipt'], { dockedReceipt: dockedReceiptSchema, secondCrewId: id });
// A false or zero value is left out by a proto3 JSON client.
const playBody = body(['handId', 'decisionNo'], {
  handId: id, decisionNo: number, cardNo: { ...number, default: 0 }, claim: { type: 'boolean', default: false }
});
const answerBody = body(['handId', 'decisionNo'], { handId: id, decisionNo: number, doubt: { type: 'boolean', default: false } });
const leaveBody = body(['handId'], { handId: id });

const NOT_A_CASINO = { error: 'The docked receipt is not a casino ringworld\'s.', code: 'docked_receipt_invalid' };

export default async function longTableRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  // The refusal of the request's docked receipt as a casino's, the docked gate's included, as `[status, body]`, or null.
  async function serviceRefusal(request) {
    const { dockedReceipt } = request.body;
    const nowMs = Date.now();
    const refused = await dockedReceiptRefusal(dockedReceipt, {
      pilotId: request.user.sub, publicKey: fastify.claimKey.key, db: prisma, nowMs, log: request.log
    });
    if (refused) return [403, refused];
    if (!isCasinoDock(dockedReceipt)) return [403, NOT_A_CASINO];
    return dockedGateRefusal(request, prisma, dockedReceipt, { nowMs });
  }

  const underLock = (playerId, work) => prisma.$transaction(async (tx) => {
    await lockPilot(tx, playerId);
    return work(tx);
  }, SETTLEMENT_TRANSACTION);

  // Runs `work(tx, playerId, nowMs)` under the pilot's lock and answers what it says as a LongTableResponse.
  async function serve(request, work) {
    const playerId = request.user.sub;
    const done = await underLock(playerId, (tx) => work(tx, playerId, longTableHouse.now()));
    return tableResponse(prisma, playerId, done);
  }

  fastify.post('/casino/table', {
    schema: schema('Look at the card table', 'Docked at a casino: this week\'s three regulars, the prizes, what a prize could still be paid today, whether today\'s table is used and the crew who may come as second. Deals nothing.', infoResponses, infoBody),
    config: { docked: 'gated' },
    preHandler: fastify.requireClaimKey
  }, async (request, reply) => {
    const refused = await serviceRefusal(request);
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const playerId = request.user.sub;
    const nowMs = longTableHouse.now();
    const row = await underLock(playerId, (tx) => currentHand(tx, playerId, nowMs));
    return tableInfo(prisma, playerId, request.body.dockedReceipt.dockedEntityId, row, nowMs);
  });

  fastify.post('/casino/table/sit', {
    schema: schema('Sit down at the card table', 'Docked at a casino: deals a hand, once a UTC day, and uses today\'s table. While a hand is running it deals nothing and answers ALREADY_APPLIED with that hand.', sitResponses, sitBody),
    config: { docked: 'gated' },
    preHandler: fastify.requireClaimKey
  }, async (request, reply) => {
    const refused = await serviceRefusal(request);
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const { dockedReceipt, secondCrewId } = request.body;
    return serve(request, (tx, playerId, nowMs) => sitDown(tx, playerId, dockedReceipt.dockedEntityId, secondCrewId, nowMs));
  });

  fastify.get('/casino/table/hand', {
    schema: schema('The card table hand', 'The pilot\'s latest hand with every step of it; passed deadlines are carried out first. NO_HAND when the pilot has none.', handResponses),
    config: { docked: 'none' }
  }, async (request) => serve(request, async (tx, playerId, nowMs) => {
    const row = await currentHand(tx, playerId, nowMs);
    return row ? { result: 'OK', row, fromStep: 1 } : { result: 'NO_HAND', row };
  }));

  fastify.post('/casino/table/play', {
    schema: schema('Lay a card', 'Answers a PLAY decision: lays one card face down, claiming the round\'s sign or yielding. A move sent again counts once.', moveResponses, playBody),
    config: { docked: 'none' }
  }, async (request) => {
    const { handId, decisionNo, cardNo, claim } = request.body;
    return serve(request, (tx, playerId, nowMs) => makeMove(tx, playerId, { kind: 'PLAY', handId, decisionNo, cardNo, claim }, nowMs));
  });

  fastify.post('/casino/table/answer', {
    schema: schema('Answer a claim', 'Answers an ANSWER decision: lets another seat\'s claim stand, or doubts it. A move sent again counts once.', moveResponses, answerBody),
    config: { docked: 'none' }
  }, async (request) => {
    const { handId, decisionNo, doubt } = request.body;
    return serve(request, (tx, playerId, nowMs) => makeMove(tx, playerId, { kind: 'ANSWER', handId, decisionNo, doubt }, nowMs));
  });

  fastify.post('/casino/table/leave', {
    schema: schema('Leave the card table', 'Leaves the running hand: the prize is forfeit and today\'s table stays used.', moveResponses, leaveBody),
    config: { docked: 'none' }
  }, async (request) => serve(request, (tx, playerId, nowMs) => leaveTable(tx, playerId, request.body.handId, nowMs)));
}
