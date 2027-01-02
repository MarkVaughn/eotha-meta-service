// The casino ringworld's services (eotha-contracts 1.87.0, meta/v1/megastructure.proto); the money and records are
// src/lib/casino.js. The docking fee is the berth permit route's (src/routes/game/dock.js).
import { SETTLEMENT_TRANSACTION } from '../../config/database.js';
import { raceClaimFrom, signRaceTicket, verifyRaceClaim } from '../../lib/casino-record.js';
import {
  CASINO_RESULT, CasinoRefusal, casinoTerms, repayLoan, sellRaceTicket, settleRace, takeGrandLeave, takeLoan
} from '../../lib/casino.js';
import { StationHailIntent } from '../../lib/contracts/penalty/eotha/rtse/v1/simulation.js';
import { nonceRef } from '../../lib/credits.js';
import { dockedGateRefusal } from '../../lib/docked-gate.js';
import { dockedReceiptRefusal, dockedReceiptSchema } from '../../lib/docked-receipt.js';
import { hailReceiptSchema, isCasinoHail, isHailReceiptFresh, verifyHailReceipt } from '../../lib/hail-receipt.js';
import { isCasinoDock } from '../../lib/outfitting-station.js';
import { lockPilot, readActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import {
  leaveResponses, loanResponses, raceResponses, repayResponses, settleRaceResponses, termsResponses
} from '../../schemas/casino.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { SECURITY } from '../../schemas/shared.js';

const schema = (summary, description, response, body) => ({
  tags: ['casino'], summary, description, security: SECURITY, response, ...(body && { body })
});

// A service bought docked at a casino ringworld (CasinoDockRequest).
const dockBody = {
  type: 'object',
  additionalProperties: false,
  required: ['dockedReceipt'],
  properties: { dockedReceipt: dockedReceiptSchema }
};

const text = { type: 'string', maxLength: 256 };
const time = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const settleBody = {
  type: 'object',
  additionalProperties: false,
  required: ['claim'],
  properties: {
    // The engine's signed CasinoRaceClaim; a zero value is left out.
    claim: {
      type: 'object',
      required: ['signature'],
      properties: {
        pilotId: text,
        ticketNonce: text,
        stationEntityId: text,
        outcome: { type: 'integer', minimum: 0, maximum: 4_294_967_295 },
        elapsedMs: time,
        finishedAtMs: time,
        signature: text
      }
    }
  }
};

// Exactly one proof of the casino the loan is repaid at (CasinoLoanRepayRequest, a oneof).
const repayBody = {
  type: 'object',
  additionalProperties: false,
  oneOf: [{ required: ['hailReceipt'] }, { required: ['dockedReceipt'] }],
  properties: { hailReceipt: hailReceiptSchema, dockedReceipt: dockedReceiptSchema }
};

const HAIL_REFUSALS = {
  hail_receipt_invalid: 'The hail receipt is not valid for this pilot or not a casino\'s.',
  hail_receipt_wrong_intent: 'The hail receipt was not issued to repay the house\'s loan.',
  hail_receipt_expired: 'The hail receipt has expired. Hail the casino again and retry.'
};

const NOT_A_CASINO = { error: 'The docked receipt is not a casino ringworld\'s.', code: 'docked_receipt_invalid' };

export default async function casinoRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  // The 403 body refusing the request's docked receipt as a casino's, or null.
  async function receiptRefusal(request, nowMs) {
    const { dockedReceipt } = request.body;
    const refused = await dockedReceiptRefusal(dockedReceipt, {
      pilotId: request.user.sub, publicKey: fastify.claimKey.key, db: prisma, nowMs, log: request.log
    });
    if (refused) return refused;
    return isCasinoDock(dockedReceipt) ? null : NOT_A_CASINO;
  }

  // The refusal of a docked service as `[status, body]`, the docked gate's included, or null.
  async function serviceRefusal(request, nowMs) {
    const refused = await receiptRefusal(request, nowMs);
    if (refused) return [403, refused];
    return dockedGateRefusal(request, prisma, request.body.dockedReceipt, { nowMs });
  }

  // CasinoServiceResponse, with the terms as they stand now.
  const answer = async (playerId, result, { charged = 0, received = 0, ticket, docking } = {}) => ({
    result,
    terms: await casinoTerms(prisma, playerId, Date.now()),
    ...(ticket && { ticket }),
    ...(docking?.applied && { docking }),
    credits_charged: charged,
    credits_received: received
  });

  // The session token re-signed with the balance, crew and loan as they now stand.
  async function sessionToken(request) {
    const ship = await readActiveShip(prisma, request.user);
    const { ship_attributes: shipAttributes } =
      toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
    return reissueToken(fastify, request, shipAttributes, ship.factions);
  }

  // Runs `work` under the pilot's lock and answers what it returns as an OK with a reissued token, or the refusal it
  // threw, which has changed nothing.
  async function serve(request, work) {
    const playerId = request.user.sub;
    let done;
    try {
      done = await prisma.$transaction(async (tx) => {
        await lockPilot(tx, playerId);
        return work(tx);
      }, SETTLEMENT_TRANSACTION);
    } catch (err) {
      if (err instanceof CasinoRefusal) return answer(playerId, err.result);
      throw err;
    }
    return { ...await answer(playerId, CASINO_RESULT.OK, done), token: await sessionToken(request) };
  }

  fastify.get('/casino', {
    schema: schema('The casino\'s terms', 'Every amount and limit of the casino ringworlds, and the pilot\'s standing with the house. Changes nothing.', termsResponses),
    config: { docked: 'none' }
  }, async (request) => casinoTerms(prisma, request.user.sub, Date.now()));

  fastify.post('/casino/race', {
    schema: schema('Buy a race ticket', 'Docked at a casino: charges the entry fee and answers a signed ticket to one run of the Inner Track. While the pilot holds a ticket of this casino that is neither settled nor expired, answers that ticket again and charges nothing. None is sold while the day\'s paid prizes, those of tickets still running and one more would pass the daily limit.', raceResponses, dockBody),
    config: { docked: 'gated' },
    preHandler: fastify.requireClaimKey
  }, async (request, reply) => {
    const voucherKey = fastify.intelVoucherKey;
    if (!voucherKey) {
      return reply.code(503).send({
        error: 'Race tickets cannot be issued: the voucher signing key is not configured.',
        code: 'casino_ticket_key_not_configured'
      });
    }
    const nowMs = Date.now();
    const refused = await serviceRefusal(request, nowMs);
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const playerId = request.user.sub;
    return serve(request, async (tx) => {
      const { row, charged } = await sellRaceTicket(tx, playerId, request.body.dockedReceipt, nowMs);
      return { charged, ticket: signRaceTicket(voucherKey, row) };
    });
  });

  fastify.post('/casino/race/settle', {
    schema: schema('Settle a race', 'Relays the engine-signed end of a run. The ticket is settled once, by this route or by the engine\'s ship state report; a won run pays its prize up to what the day it finished in has left. A repeat answers OK with what the ticket paid and changes nothing.', settleRaceResponses, settleBody),
    config: { docked: 'none' },
    preHandler: fastify.requireClaimKey
  }, async (request) => {
    const playerId = request.user.sub;
    const claim = raceClaimFrom(request.body.claim);
    if (!verifyRaceClaim(claim, { pilotId: playerId, publicKey: fastify.claimKey.key })) {
      return answer(playerId, CASINO_RESULT.REJECTED);
    }
    return serve(request, async (tx) => ({ received: await settleRace(tx, playerId, claim) }));
  });

  fastify.post('/casino/leave', {
    schema: schema('Buy grand leave', 'Docked at a casino: every crew member aboard below full morale goes to full, for a price per head; once a docking and once a day. Crew held by customs take no part and are not charged for.', leaveResponses, dockBody),
    config: { docked: 'gated' },
    preHandler: fastify.requireClaimKey
  }, async (request, reply) => {
    const nowMs = Date.now();
    const refused = await serviceRefusal(request, nowMs);
    if (refused) return reply.code(refused[0]).send(refused[1]);
    return serve(request, async (tx) => takeGrandLeave(tx, request.user, request.body.dockedReceipt, nowMs));
  });

  fastify.post('/casino/loan', {
    schema: schema('Take the house\'s loan', 'Docked at a casino: lends the house\'s loan, one at a time, with no interest. Unpaid past its term, the casinos refuse docking until it is repaid.', loanResponses, dockBody),
    config: { docked: 'gated' },
    preHandler: fastify.requireClaimKey
  }, async (request, reply) => {
    const nowMs = Date.now();
    const refused = await serviceRefusal(request, nowMs);
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const playerId = request.user.sub;
    return serve(request, async (tx) => ({ received: await takeLoan(tx, playerId, request.body.dockedReceipt, nowMs) }));
  });

  // Not held to the docked gate: a pilot repays whatever the dock thinks of them.
  fastify.post('/casino/loan/repay', {
    schema: schema('Repay the house\'s loan', 'Repays the whole loan, with the receipt of a SETTLE_CASINO_LOAN hail from outside or a docked receipt at the desk; no docking fee either way.', repayResponses, repayBody),
    config: { docked: 'exempt' },
    preHandler: fastify.requireClaimKey
  }, async (request, reply) => {
    const playerId = request.user.sub;
    const { hailReceipt, dockedReceipt } = request.body;
    const nowMs = Date.now();
    if (dockedReceipt) {
      const refused = await receiptRefusal(request, nowMs);
      if (refused) return reply.code(403).send(refused);
    } else {
      const code = hailReceipt.pilotId !== playerId || !verifyHailReceipt(hailReceipt, fastify.claimKey.key) || !isCasinoHail(hailReceipt)
        ? 'hail_receipt_invalid'
        : hailReceipt.hailIntent !== StationHailIntent.STATION_HAIL_INTENT_SETTLE_CASINO_LOAN ? 'hail_receipt_wrong_intent'
          : !isHailReceiptFresh(hailReceipt, nowMs) ? 'hail_receipt_expired' : null;
      if (code) return reply.code(403).send({ error: HAIL_REFUSALS[code], code });
    }
    const hailNonce = dockedReceipt ? null : nonceRef(hailReceipt.nonce);
    const referenceId = hailNonce ?? nonceRef(dockedReceipt.nonce);
    return serve(request, async (tx) => ({ charged: await repayLoan(tx, playerId, { hailNonce, referenceId }) }));
  });
}
