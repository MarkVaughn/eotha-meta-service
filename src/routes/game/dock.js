import { randomBytes } from 'node:crypto';
import { BERTH_FEE_CREDITS, BERTH_PERMIT_RENEW_MS, BERTH_PERMIT_TTL_MS } from '../../config/docking.js';
import { berthView, chargesBerth, coveringBerth } from '../../lib/berth.js';
import { isPresentablePermit, signBerthPermit } from '../../lib/berth-permit.js';
import { StationHailIntent } from '../../lib/contracts/penalty/eotha/rtse/v1/simulation.js';
import { stationLockoutRefusal } from '../../lib/customs.js';
import { DOCKED_ENTITY_ID_PATTERN, dockedReceiptRefusal, dockedReceiptSchema } from '../../lib/docked-receipt.js';
import { hailReceiptSchema, isHailReceiptFresh, verifyHailReceipt } from '../../lib/hail-receipt.js';
import { lockPilot } from '../../lib/ship.js';

// `dockedReceipt` is optional in the status schema on purpose: its absence is answered with the coded 403
// `docked_receipt_required` rather than a generic schema 400. `stationId`, when sent, is the dock the client believes
// the ship is at (or, paying with a hail, the yard it hailed); a receipt from any other dock is refused.
const statusSchema = {
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      stationId: { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN },
      dockedReceipt: dockedReceiptSchema
    }
  }
};

// Exactly one proof of where the berth is bought (the mining permit's pattern): a hail of the yard from space, the
// normal path (eotha-contracts 1.45.0), or a docking at it that no permit covers yet. Neither or both is a schema 400.
const paySchema = {
  body: {
    type: 'object',
    additionalProperties: false,
    oneOf: [{ required: ['hailReceipt'] }, { required: ['dockedReceipt'] }],
    properties: {
      stationId: { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN },
      hailReceipt: hailReceiptSchema,
      dockedReceipt: dockedReceiptSchema
    }
  }
};

const KEY_NOT_CONFIGURED = {
  error: 'Berth permits cannot be issued: the voucher signing key is not configured.',
  code: 'berth_permit_key_not_configured'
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

  // Where a berth is bought from a hail receipt the engine signed: `{ kind: 'HAIL', stationId, systemH3, proofNonce,
  // fresh }` (`proofNonce` in hex), or `{ refused: [status, body] }`. The engine mints a REQUEST_BERTH receipt only at a
  // guild shipyard, which is never faction-held, so intent 5 with no governing faction is the signed fact that the
  // hailed dock is a yard that charges a berth. Freshness is reported rather than refused: a repeat of a receipt that
  // already bought a permit is answered with it however old the receipt is. Stateless apart from the lockout read.
  async function hailedBerth(request, nowMs) {
    const { stationId, hailReceipt } = request.body;
    if (hailReceipt.pilotId !== request.user.sub || !verifyHailReceipt(hailReceipt, fastify.claimKey.key)) {
      return { refused: [403, { error: 'The hail receipt is not valid for this pilot.', code: 'hail_receipt_invalid' }] };
    }
    if (hailReceipt.hailIntent !== StationHailIntent.STATION_HAIL_INTENT_REQUEST_BERTH || hailReceipt.controllingFactionId !== '') {
      return { refused: [403, { error: 'The hail receipt was not issued for a guild shipyard berth.', code: 'hail_receipt_wrong_intent' }] };
    }
    if (stationId !== undefined && stationId !== hailReceipt.stationEntityId) {
      return { refused: [403, { error: 'The hail receipt is for a different station.', code: 'hail_receipt_wrong_station' }] };
    }
    const lockout = await stationLockoutRefusal(prisma, request.user.sub, hailReceipt.stationEntityId, nowMs);
    if (lockout) return { refused: [403, lockout] };
    return {
      kind: 'HAIL',
      stationId: hailReceipt.stationEntityId,
      systemH3: hailReceipt.systemH3,
      proofNonce: Buffer.from(hailReceipt.nonce, 'base64').toString('hex'),
      fresh: isHailReceiptFresh(hailReceipt, nowMs)
    };
  }

  // The same from a docked receipt: a yard receipt buys a permit that covers the docking it vouches for (a pilot docked
  // without a permit: a docking from before permits, or an engine that does not enforce them yet) and, for the rest of
  // its hour, a re-docking at the yard.
  async function dockedBerth(request, nowMs) {
    const refused = await dockedRefusal(request, nowMs);
    if (refused) return { refused };
    const receipt = request.body.dockedReceipt;
    if (!chargesBerth(receipt)) {
      return { refused: [409, { error: 'This dock charges no berth fee.', code: 'berth_not_required', station_id: receipt.dockedEntityId }] };
    }
    return {
      kind: 'DOCKED',
      stationId: receipt.dockedEntityId,
      systemH3: receipt.systemH3,
      proofNonce: Buffer.from(receipt.nonce, 'base64').toString('hex'),
      fresh: true,
      receipt
    };
  }

  const balanceOf = async (db, playerId) => (await db.player.findUnique({ where: { id: playerId }, select: { credits: true } }))?.credits ?? 0;

  // The signed permit of a row the engine can dock with, or null for a permit backfilled from a legacy payment.
  const presentable = (voucherKey, row) => (row && isPresentablePermit(row) ? signBerthPermit(voucherKey, row) : null);

  // Whether the docking the receipt vouches for owes a berth fee, and whether it is paid: `berth_required` is false at
  // every dock but the guild shipyard; `paid` is true when the docking needs no berth or a permit (or a legacy payment)
  // covers it, `berth` being what covers it. Changes nothing.
  fastify.post('/dock/berth/status', { schema: statusSchema, preHandler: fastify.requireClaimKey }, async (request, reply) => {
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

  // The berth fee and the pilot's berth permits that still run, each signed as the engine takes it, so a client can
  // show the price before it pays and dock again with a permit it already holds. Changes nothing.
  fastify.get('/dock/berth/permits', async (request, reply) => {
    const voucherKey = fastify.intelVoucherKey;
    if (!voucherKey) return reply.code(503).send(KEY_NOT_CONFIGURED);
    const playerId = request.user.sub;
    const rows = await prisma.berthPermit.findMany({
      where: { playerId, expiresAt: { gt: new Date() }, systemH3: { not: '' } },
      orderBy: { expiresAt: 'desc' }
    });
    return {
      fee_credits: BERTH_FEE_CREDITS,
      permits: rows.map((row) => signBerthPermit(voucherKey, row)),
      credits: await balanceOf(prisma, playerId)
    };
  });

  // Pays the guild shipyard's berth fee for a berth permit (eotha-contracts 1.45.0), all or nothing: the balance never
  // goes below zero. The permit is bound to the pilot, the yard and its system and runs BERTH_PERMIT_TTL_MS; the engine
  // docks the pilot at the yard only with it. Under the pilot's lock, in order:
  //   1. a receipt (by its nonce) that was answered before is answered with the same permit, uncharged, at any time;
  //   2. paying with a hail, a permit for the yard with at least BERTH_PERMIT_RENEW_MS left is answered, uncharged;
  //      paying with a docked receipt, a permit or legacy payment that covers the docking is;
  //   3. otherwise the fee is debited and a new permit issued.
  // Without the voucher key nothing is charged: 503 berth_permit_key_not_configured.
  fastify.post('/dock/berth', { schema: paySchema, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const voucherKey = fastify.intelVoucherKey;
    if (!voucherKey) return reply.code(503).send(KEY_NOT_CONFIGURED);
    const playerId = request.user.sub;
    const nowMs = Date.now();
    const proof = request.body.hailReceipt ? await hailedBerth(request, nowMs) : await dockedBerth(request, nowMs);
    if (proof.refused) return reply.code(proof.refused[0]).send(proof.refused[1]);

    try {
      // The pilot's lock serialises the payment with every other spend of the pilot's, so one proof is never charged twice.
      const outcome = await prisma.$transaction(async (tx) => {
        await lockPilot(tx, playerId);
        const redeemed = await tx.berthPermitRedemption.findUnique({
          where: { playerId_proofNonce: { playerId, proofNonce: proof.proofNonce } },
          include: { permit: true }
        });
        if (redeemed) return { covering: { permit: redeemed.permit }, charged: 0, replayed: true };
        if (!proof.fresh) {
          throw new BerthRefused(403, { error: 'The hail receipt has expired. Hail the yard again and retry.', code: 'hail_receipt_expired' });
        }

        const held = proof.kind === 'DOCKED'
          ? await coveringBerth(tx, playerId, proof.receipt)
          : await liveBerthPermit(tx, playerId, proof, Date.now());
        if (held?.permit) {
          await tx.berthPermitRedemption.create({ data: { playerId, proofNonce: proof.proofNonce, permitId: held.permit.id } });
          return { covering: held, charged: 0, replayed: true };
        }
        // Only a docking a legacy payment covers: there is no permit to answer with, and nothing to record.
        if (held) return { covering: held, charged: 0, replayed: true };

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
        const issuedAtMs = Date.now();
        const permit = await tx.berthPermit.create({
          data: {
            playerId,
            stationId: proof.stationId,
            systemH3: proof.systemH3,
            feeCredits: BERTH_FEE_CREDITS,
            nonce: randomBytes(16),
            issuedAt: new Date(issuedAtMs),
            expiresAt: new Date(issuedAtMs + BERTH_PERMIT_TTL_MS),
            proof: proof.kind,
            coversDockedAtMs: proof.kind === 'DOCKED' ? BigInt(proof.receipt.dockedAtMs) : null
          }
        });
        await tx.berthPermitRedemption.create({ data: { playerId, proofNonce: proof.proofNonce, permitId: permit.id } });
        return { covering: { permit }, charged: BERTH_FEE_CREDITS, replayed: false };
      });
      return {
        success: true,
        station_id: proof.stationId,
        fee_credits: BERTH_FEE_CREDITS,
        charged_credits: outcome.charged,
        replayed: outcome.replayed,
        permit: presentable(voucherKey, outcome.covering.permit),
        berth: berthView(outcome.covering),
        credits: await balanceOf(prisma, playerId)
      };
    } catch (error) {
      if (error instanceof BerthRefused) return reply.code(error.status).send(error.body);
      throw error;
    }
  });
}

// Inside the transaction that holds the pilot's lock: `{ permit }`, the pilot's permit for the hailed yard and system
// with at least BERTH_PERMIT_RENEW_MS left at `nowMs`, so two hails a minute apart cost one fee, or null.
async function liveBerthPermit(tx, playerId, { stationId, systemH3 }, nowMs) {
  const permit = await tx.berthPermit.findFirst({
    where: { playerId, stationId, systemH3, expiresAt: { gte: new Date(nowMs + BERTH_PERMIT_RENEW_MS) } },
    orderBy: { expiresAt: 'desc' }
  });
  return permit ? { permit } : null;
}
