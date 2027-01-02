import { randomBytes } from 'node:crypto';
import { CASINO_DOCKING_FEE_CREDITS } from '../../config/casino.js';
import { BERTH_FEE_CREDITS, BERTH_PERMIT_RENEW_MS, BERTH_PERMIT_TTL_MS } from '../../config/docking.js';
import { CASINO_GUILD_ID, MERC_GUILD_ID } from '../../config/guild.js';
import { handsInCasinoJob } from '../../lib/berth.js';
import { signBerthPermit } from '../../lib/berth-permit.js';
import { loanOverdue } from '../../lib/casino.js';
import { StationHailIntent } from '../../lib/contracts/penalty/eotha/rtse/v1/simulation.js';
import { stationLockoutRefusal } from '../../lib/customs.js';
import { DOCKED_ENTITY_ID_PATTERN } from '../../lib/docked-receipt.js';
import { guildBanRefusal } from '../../lib/guild-ban.js';
import { hailReceiptSchema, isCasinoHail, isHailReceiptFresh, verifyHailReceipt } from '../../lib/hail-receipt.js';
import { lockPilot } from '../../lib/ship.js';
import { CREDIT_REASONS, changeCredits } from '../../lib/credits.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { buyBerthResponses, listPermitsResponses } from '../../schemas/dock.js';
import { SECURITY } from '../../schemas/shared.js';

// The berth is bought from space with the yard's hail receipt (eotha-contracts 1.45.0), before docking: the engine
// docks a pilot at the yard only with the permit it buys. `stationId`, when sent, is the yard the client believes it
// hailed; a receipt from any other dock is refused.
const paySchema = {
  tags: ['dock'],
  summary: 'Buy a berth permit at a guild shipyard or a casino ringworld',
  description: 'Pays the guild shipyard\'s berth fee with the yard\'s hail receipt (`hailReceipt`, from hailing the yard before docking) and answers a signed berth permit, which the engine requires to dock the pilot at the yard. The permit is bound to the pilot, the yard and its system and runs one hour. All or nothing: the balance never goes below zero. A receipt that already bought a permit is answered with the same permit, uncharged, at any time; so is a new hail while the pilot holds a permit for the yard with at least 10 minutes left. Refused when the receipt is not valid for this pilot or not for a shipyard berth (403 hail_receipt_invalid, hail_receipt_wrong_intent, hail_receipt_wrong_station), is stale (403 hail_receipt_expired), when the yard or the guild has barred the pilot (403 station_locked_out), when the dock is a casino and the pilot\'s house loan is overdue (403 casino_loan_overdue), when the balance is short (402 insufficient_credits), or when the service has no signing key (503). A casino ringworld\'s hail receipt (`dockableKind` 6) buys its berth the same way for the casino\'s docking fee, and for nothing (`fee_credits` 0) while the pilot holds one of its bounties with the fugitive captured, to be handed in there.',
  security: SECURITY,
  response: buyBerthResponses,
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['hailReceipt'],
    properties: {
      stationId: { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN },
      hailReceipt: hailReceiptSchema,
      dockedReceipt: false
    }
  }
};

const listPermitsSchema = {
  tags: ['dock'],
  summary: 'The berth fee and the pilot\'s berth permits',
  description: 'The guild shipyard\'s berth fee and the pilot\'s berth permits that have not expired, each signed as the engine takes it, so a client can show the price before it pays and dock again with a permit it already holds. Changes nothing. Answers 503 when the service has no voucher signing key.',
  security: SECURITY,
  response: listPermitsResponses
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

// Neither route takes a docked receipt: a berth is bought and listed from space, so there is no docking to gate.
const NOT_DOCKED = { docked: 'none' };

export default async function dockRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  // Where a berth is bought from a hail receipt the engine signed: `{ stationId, systemH3, proofNonce, fresh, casino }`
  // (`proofNonce` in hex), or `{ refused: [status, body] }`. The engine mints a REQUEST_BERTH receipt only at a guild
  // shipyard or a casino ringworld, neither ever faction-held, so intent 5 with no governing faction is the signed fact
  // that the hailed dock charges a berth, and a signed dockable kind that it is a casino. A pilot the dock has locked
  // out, or its guild has banned (eotha-contracts 1.47.0), is sold no permit and is not answered with one it bought
  // before; nor, at a casino, is one whose loan is overdue (1.87.0). Freshness is reported rather than refused: a repeat
  // of a receipt that already bought a permit is answered with it however old the receipt is. Stateless apart from the
  // lockout and ban reads.
  async function hailedBerth(request, nowMs) {
    const { stationId, hailReceipt } = request.body;
    if (hailReceipt.pilotId !== request.user.sub || !verifyHailReceipt(hailReceipt, fastify.claimKey.key)) {
      return { refused: [403, { error: 'The hail receipt is not valid for this pilot.', code: 'hail_receipt_invalid' }] };
    }
    if (hailReceipt.hailIntent !== StationHailIntent.STATION_HAIL_INTENT_REQUEST_BERTH || hailReceipt.controllingFactionId !== '') {
      return { refused: [403, { error: 'The hail receipt was not issued for a berth.', code: 'hail_receipt_wrong_intent' }] };
    }
    if (stationId !== undefined && stationId !== hailReceipt.stationEntityId) {
      return { refused: [403, { error: 'The hail receipt is for a different station.', code: 'hail_receipt_wrong_station' }] };
    }
    const lockout = await stationLockoutRefusal(prisma, request.user.sub, hailReceipt.stationEntityId, nowMs);
    if (lockout) return { refused: [403, lockout] };
    const casino = isCasinoHail(hailReceipt);
    const banned = await guildBanRefusal(
      prisma, request.user.sub, hailReceipt.stationEntityId, nowMs, casino ? CASINO_GUILD_ID : MERC_GUILD_ID
    );
    if (banned) return { refused: [403, banned] };
    if (casino && await loanOverdue(prisma, request.user.sub, nowMs)) {
      return { refused: [403, { error: 'The house gives no berth until its loan is repaid.', code: 'casino_loan_overdue' }] };
    }
    return {
      casino,
      stationId: hailReceipt.stationEntityId,
      systemH3: hailReceipt.systemH3,
      proofNonce: Buffer.from(hailReceipt.nonce, 'base64').toString('hex'),
      fresh: isHailReceiptFresh(hailReceipt, nowMs)
    };
  }

  const balanceOf = async (db, playerId) => (await db.player.findUnique({ where: { id: playerId }, select: { credits: true } }))?.credits ?? 0;

  // The berth fee and the pilot's berth permits that still run, each signed as the engine takes it, so a client can
  // show the price before it pays and dock again with a permit it already holds. Changes nothing.
  fastify.get('/dock/berth/permits', { schema: listPermitsSchema, config: NOT_DOCKED }, async (request, reply) => {
    const voucherKey = fastify.intelVoucherKey;
    if (!voucherKey) return reply.code(503).send(KEY_NOT_CONFIGURED);
    const playerId = request.user.sub;
    const rows = await prisma.berthPermit.findMany({
      where: { playerId, expiresAt: { gt: new Date() } },
      orderBy: { expiresAt: 'desc' }
    });
    return {
      fee_credits: BERTH_FEE_CREDITS,
      permits: rows.map((row) => signBerthPermit(voucherKey, row)),
      credits: await balanceOf(prisma, playerId)
    };
  });

  // Pays the guild shipyard's berth fee for a berth permit (eotha-contracts 1.45.0) with the yard's hail receipt, all or
  // nothing: the balance never goes below zero. The permit is bound to the pilot, the yard and its system and runs
  // BERTH_PERMIT_TTL_MS; the engine docks the pilot at the yard only with it. Under the pilot's lock, in order:
  //   1. a receipt (by its nonce) that was answered before is answered with the same permit, uncharged, at any time;
  //   2. a permit for the yard with at least BERTH_PERMIT_RENEW_MS left is answered, uncharged;
  //   3. otherwise the fee is debited and a new permit issued.
  // Without the voucher key nothing is charged: 503 berth_permit_key_not_configured.
  fastify.post('/dock/berth', { schema: paySchema, config: NOT_DOCKED, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const voucherKey = fastify.intelVoucherKey;
    if (!voucherKey) return reply.code(503).send(KEY_NOT_CONFIGURED);
    const playerId = request.user.sub;
    const proof = await hailedBerth(request, Date.now());
    if (proof.refused) return reply.code(proof.refused[0]).send(proof.refused[1]);

    try {
      // The pilot's lock serialises the payment with every other spend of the pilot's, so one proof is never charged twice.
      const outcome = await prisma.$transaction(async (tx) => {
        await lockPilot(tx, playerId);
        const redeemed = await tx.berthPermitRedemption.findUnique({
          where: { playerId_proofNonce: { playerId, proofNonce: proof.proofNonce } },
          include: { permit: true }
        });
        if (redeemed) return { permit: redeemed.permit, charged: 0, replayed: true };
        if (!proof.fresh) {
          throw new BerthRefused(403, { error: 'The hail receipt has expired. Hail the yard again and retry.', code: 'hail_receipt_expired' });
        }

        const held = await liveBerthPermit(tx, playerId, proof, Date.now());
        if (held) {
          await tx.berthPermitRedemption.create({ data: { playerId, proofNonce: proof.proofNonce, permitId: held.id } });
          return { permit: held, charged: 0, replayed: true };
        }

        const fee = !proof.casino ? BERTH_FEE_CREDITS
          : await handsInCasinoJob(tx, playerId, proof.stationId) ? 0 : CASINO_DOCKING_FEE_CREDITS;
        const paid = await changeCredits(tx, playerId, -fee, { reason: CREDIT_REASONS.BERTH_FEE, referenceId: proof.proofNonce });
        if (paid === null) {
          throw new BerthRefused(402, {
            error: 'Not enough credits for the berth fee; fee_credits is its price.',
            code: 'insufficient_credits',
            fee_credits: fee,
            credits: await balanceOf(tx, playerId)
          });
        }
        const issuedAtMs = Date.now();
        const permit = await tx.berthPermit.create({
          data: {
            playerId,
            stationId: proof.stationId,
            systemH3: proof.systemH3,
            feeCredits: fee,
            nonce: randomBytes(16),
            issuedAt: new Date(issuedAtMs),
            expiresAt: new Date(issuedAtMs + BERTH_PERMIT_TTL_MS),
            proof: 'HAIL'
          }
        });
        await tx.berthPermitRedemption.create({ data: { playerId, proofNonce: proof.proofNonce, permitId: permit.id } });
        return { permit, charged: fee, replayed: false };
      });
      return {
        success: true,
        station_id: proof.stationId,
        // The casino's fee as this permit was sold: 0 for a pilot who came to hand in one of its jobs.
        fee_credits: outcome.permit.feeCredits,
        charged_credits: outcome.charged,
        replayed: outcome.replayed,
        permit: signBerthPermit(voucherKey, outcome.permit),
        credits: await balanceOf(prisma, playerId)
      };
    } catch (error) {
      if (error instanceof BerthRefused) return reply.code(error.status).send(error.body);
      throw error;
    }
  });
}

// Inside the transaction that holds the pilot's lock: the pilot's permit for the hailed yard and system with at least
// BERTH_PERMIT_RENEW_MS left at `nowMs`, so two hails a minute apart cost one fee, or null.
function liveBerthPermit(tx, playerId, { stationId, systemH3 }, nowMs) {
  return tx.berthPermit.findFirst({
    where: { playerId, stationId, systemH3, expiresAt: { gte: new Date(nowMs + BERTH_PERMIT_RENEW_MS) } },
    orderBy: { expiresAt: 'desc' }
  });
}
