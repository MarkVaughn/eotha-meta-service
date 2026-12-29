// Settles NPC credit ransoms and merchant trade (eotha-contracts 1.27.0, "Credit ransoms and merchant trade"), the
// rewards of rescued merchants (1.35.0, "Rescue outcomes") and the price of a merchant's tip (1.67.0, "Merchant tips").
// The engine owns no credits: it signs what is to be spent or paid, the client relays it, and this service settles it,
// each request in one transaction under the pilot's lock.
import { MAX_REWARD_CREDITS } from '../../config/missions.js';
import { SETTLEMENT } from '../../config/crew-morale.js';
import { isFactionId } from '../../config/factions.js';
import { NPC_SETTLEMENT, NPC_SETTLEMENT_KIND, NPC_TRADE_SIDE } from '../../config/npc.js';
import { RESCUE_CAPTAIN_XP, RESCUE_STANDING_GAIN } from '../../config/rescue.js';
import { awardCaptainXp } from '../../lib/captain.js';
import { CARGO_REFUSALS, CARGO_WRITE, applyCargoWrite, currentLease, toStoredLots } from '../../lib/cargo.js';
import { deductCrewRevenueShare, payrollCrewOf, recordCrewSettlement, recordRescueGratitude } from '../../lib/crew.js';
import {
  ransomReceiptSchema,
  rescueRewardSchema,
  signSettlementVoucher,
  tipReceiptSchema,
  tradeRecordOf,
  tradeRecordSchema,
  verifyRansomReceipt,
  verifyRescueReward,
  verifyTipReceipt,
  verifyTradeRecord
} from '../../lib/npc-settlement.js';
import { LEDGER_REASONS, adjustReputation, factionsClaim } from '../../lib/reputation.js';
import { lockActiveShip, lockPilot, reissueToken, toLoadout } from '../../lib/ship.js';
import { CREDIT_REASONS, changeCredits } from '../../lib/credits.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { ransomResponses, tradeResponses, rescueResponses, tipResponses } from '../../schemas/npc.js';
import { SECURITY } from '../../schemas/shared.js';

const ransomSchema = {
  tags: ['npc'],
  summary: 'Pay a pirate\'s ransom',
  description: 'Debits a ransom the engine signed, once per encounter, and answers the signed voucher the engine takes.',
  security: SECURITY,
  response: ransomResponses,
  body: { type: 'object', required: ['ransomReceipt'], properties: { ransomReceipt: ransomReceiptSchema } }
};

const tradeSchema = {
  tags: ['npc'],
  summary: 'Trade with an NPC ship',
  description: 'Settles a trade record the engine signed: a purchase debits and answers a voucher; a sale credits the pilot less the crew\'s share.',
  security: SECURITY,
  response: tradeResponses,
  body: { type: 'object', required: ['tradeRecord'], properties: { tradeRecord: tradeRecordSchema } }
};

const rescueSchema = {
  tags: ['npc'],
  summary: 'Claim a rescue reward',
  description: 'Settles the reward for repairing a stranded merchant: credits, captain XP, standing and crew morale, once per rescue.',
  security: SECURITY,
  response: rescueResponses,
  body: { type: 'object', required: ['rescueReward'], properties: { rescueReward: rescueRewardSchema } }
};

const tipSchema = {
  tags: ['npc'],
  summary: 'Pay for a merchant\'s tip',
  description: 'Debits the price of a tip the engine signed, once per nonce, and answers the signed voucher the engine takes.',
  security: SECURITY,
  response: tipResponses,
  body: { type: 'object', required: ['tipReceipt'], properties: { tipReceipt: tipReceiptSchema } }
};

const refusal = (status, error, code, extra = {}) => ({ status, body: { error, code, ...extra } });

const NONCE_CONFLICT = refusal(409, 'This record\'s nonce already settled something else.', 'npc_nonce_conflict');
const EXPIRED = refusal(409, 'The time to pay this has passed; nothing was debited.', 'npc_payment_expired');
const OVERFLOW = refusal(409, 'The payment would overflow the credit balance.', 'credit_overflow');
const PURCHASE_SUPERSEDED = refusal(
  409,
  'A later cargo record of this session is already stored, so the purchase cannot be written; nothing was debited.',
  'npc_purchase_superseded'
);

// Thrown inside a transaction that has already written, to roll it back and answer with `refused`.
class Rollback extends Error {
  constructor(refused) {
    super(refused.body.code);
    this.refused = refused;
  }
}

const creditsOf = async (tx, playerId) =>
  (await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } })).credits;

const holdOf = async (tx, playerId) => (await currentLease(tx, playerId))?.lots ?? [];

// Takes `amount` off the balance only if the balance covers it, whole or not at all. Returns the refusal otherwise.
async function debit(tx, playerId, amount, entry) {
  // An amount past the 32-bit balance column is more than any pilot can hold.
  if (amount <= MAX_REWARD_CREDITS) {
    if (await changeCredits(tx, playerId, -amount, entry) !== null) return null;
  }
  const credits = await creditsOf(tx, playerId);
  return refusal(402, `Insufficient credits: this costs ${amount}, balance is ${credits}.`, 'insufficient_credits', {
    cost_credits: amount,
    credits
  });
}

export default async function npcRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  const send = (reply, { status, body }) => reply.code(status).send(body);

  // A debit is useless to the pilot without the voucher, so without the key nothing is debited at all.
  const noVoucherKey = refusal(503, 'This service cannot sign settlement vouchers.', 'npc_voucher_key_not_configured');

  // Signed from the committed row, so a voucher never exists for a debit that did not happen.
  const voucherOf = (row, kind) => signSettlementVoucher(fastify.intelVoucherKey, {
    pilotId: row.playerId,
    kind,
    receiptNonce: row.nonce,
    amountCredits: row.amountCredits,
    settledAtMs: Number(row.settledAtMs)
  });

  async function transact(fn) {
    try {
      return await prisma.$transaction(fn);
    } catch (err) {
      if (err instanceof Rollback) return { refused: err.refused };
      throw err;
    }
  }

  // A pirate's ransom: debited once per encounter, never partly, and only inside the receipt's payment window. A repeat
  // is answered with the same voucher whatever the time.
  fastify.post('/npc/ransom', { schema: ransomSchema, config: { docked: 'none' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const receipt = request.body.ransomReceipt;
    if (receipt.pilotId !== playerId || !verifyRansomReceipt(receipt, fastify.claimKey.key)) {
      return send(reply, refusal(403, 'The ransom receipt is not valid for this pilot.', 'npc_ransom_receipt_invalid'));
    }
    if (!fastify.intelVoucherKey) return send(reply, noVoucherKey);
    const nonce = Buffer.from(receipt.nonce, 'base64');
    const { encounterId, amountCredits } = receipt;

    const outcome = await transact(async (tx) => {
      await lockPilot(tx, playerId);
      const settled = await tx.npcSettlement.findUnique({ where: { playerId_encounterId: { playerId, encounterId } } });
      if (settled) return { row: settled, replayed: true, credits: await creditsOf(tx, playerId) };
      if (await tx.npcSettlement.findUnique({ where: { nonce } })) return { refused: NONCE_CONFLICT };
      // Read under the lock: waiting for it must not stretch the window.
      const nowMs = Date.now();
      if (nowMs > receipt.expiresAtMs) return { refused: EXPIRED };
      const unaffordable = await debit(tx, playerId, amountCredits, {
        reason: CREDIT_REASONS.NPC_RANSOM, referenceId: nonce.toString('hex')
      });
      if (unaffordable) return { refused: unaffordable };
      const row = await tx.npcSettlement.create({
        data: {
          playerId, nonce, kind: NPC_SETTLEMENT.RANSOM, encounterId, systemH3: receipt.systemH3, amountCredits,
          settledAtMs: BigInt(nowMs)
        }
      });
      return { row, replayed: false, credits: await creditsOf(tx, playerId) };
    });
    if (outcome.refused) return send(reply, outcome.refused);
    return {
      voucher: voucherOf(outcome.row, NPC_SETTLEMENT_KIND.RANSOM),
      credits: outcome.credits,
      replayed: outcome.replayed
    };
  });

  // A merchant's tip: debited once per nonce, never partly, and only inside the receipt's payment window. Every
  // greeting of the ship signs a new receipt under the same nonce, so a later one is answered with the same voucher and
  // debits nothing, whatever the time. The receipt says nothing of what the merchant knows.
  fastify.post('/npc/tip', { schema: tipSchema, config: { docked: 'none' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const receipt = request.body.tipReceipt;
    if (receipt.pilotId !== playerId || !verifyTipReceipt(receipt, fastify.claimKey.key)) {
      return send(reply, refusal(403, 'The tip receipt is not valid for this pilot.', 'npc_tip_receipt_invalid'));
    }
    if (!fastify.intelVoucherKey) return send(reply, noVoucherKey);
    const nonce = Buffer.from(receipt.nonce, 'base64');
    const { amountCredits } = receipt;

    const outcome = await transact(async (tx) => {
      await lockPilot(tx, playerId);
      const settled = await tx.npcSettlement.findUnique({ where: { nonce } });
      if (settled) {
        const same = settled.playerId === playerId && settled.kind === NPC_SETTLEMENT.TIP;
        return same ? { row: settled, replayed: true, credits: await creditsOf(tx, playerId) } : { refused: NONCE_CONFLICT };
      }
      // Read under the lock: waiting for it must not stretch the window.
      const nowMs = Date.now();
      if (nowMs > receipt.expiresAtMs) return { refused: EXPIRED };
      const unaffordable = await debit(tx, playerId, amountCredits, {
        reason: CREDIT_REASONS.NPC_TIP, referenceId: nonce.toString('hex')
      });
      if (unaffordable) return { refused: unaffordable };
      const row = await tx.npcSettlement.create({
        data: { playerId, nonce, kind: NPC_SETTLEMENT.TIP, amountCredits, settledAtMs: BigInt(nowMs) }
      });
      return { row, replayed: false, credits: await creditsOf(tx, playerId) };
    });
    if (outcome.refused) return send(reply, outcome.refused);
    return {
      voucher: voucherOf(outcome.row, NPC_SETTLEMENT_KIND.TIP),
      credits: outcome.credits,
      replayed: outcome.replayed
    };
  });

  // A purchase: the debit and the hold holding the goods are one transaction, so neither happens without the other.
  async function settlePurchase(request, reply, record) {
    if (!fastify.intelVoucherKey) return send(reply, noVoucherKey);
    const playerId = request.user.sub;
    const nonce = Buffer.from(record.nonce, 'base64');

    const outcome = await transact(async (tx) => {
      await lockActiveShip(tx, request.user);
      const answer = async (row, replayed) =>
        ({ row, replayed, credits: await creditsOf(tx, playerId), lots: await holdOf(tx, playerId) });
      const settled = await tx.npcSettlement.findUnique({ where: { nonce } });
      if (settled) {
        const same = settled.playerId === playerId && settled.kind === NPC_SETTLEMENT.PURCHASE;
        return same ? answer(settled, true) : { refused: NONCE_CONFLICT };
      }
      const nowMs = Date.now();
      if (nowMs > record.expiresAtMs) return { refused: EXPIRED };
      // Unlike a sale, a purchase settles only when it writes: goods missing from the stored hold must not be paid for.
      const { outcome: write } = await applyCargoWrite(tx, playerId, {
        leaseId: record.leaseId, sessionId: record.sessionId, seq: record.seq, lots: toStoredLots(record.remaining)
      });
      if (CARGO_REFUSALS[write]) return { refused: { status: 409, body: CARGO_REFUSALS[write] } };
      if (write !== CARGO_WRITE.APPLIED) return { refused: PURCHASE_SUPERSEDED };
      const unaffordable = await debit(tx, playerId, record.totalCredits, {
        reason: CREDIT_REASONS.NPC_PURCHASE, referenceId: nonce.toString('hex')
      });
      // The hold is already written: only throwing takes it back.
      if (unaffordable) throw new Rollback(unaffordable);
      const row = await tx.npcSettlement.create({
        data: {
          playerId, nonce, kind: NPC_SETTLEMENT.PURCHASE, systemH3: record.systemH3,
          amountCredits: record.totalCredits, tradeId: record.tradeId, leaseId: record.leaseId,
          seq: BigInt(record.seq), items: toStoredLots(record.items), settledAtMs: BigInt(nowMs)
        }
      });
      return answer(row, false);
    });
    if (outcome.refused) return send(reply, outcome.refused);
    return {
      voucher: voucherOf(outcome.row, NPC_SETTLEMENT_KIND.PURCHASE),
      credits: outcome.credits,
      lots: outcome.lots,
      replayed: outcome.replayed
    };
  }

  // A sale to a merchant: the signed total, paid once per nonce under the cargo fencing rule, less the crew's share.
  // No station, so no amnesty and no domestic standing.
  async function settleSale(request, reply, record) {
    const playerId = request.user.sub;
    const nonce = Buffer.from(record.nonce, 'base64');
    const overflow = refusal(409, 'The sale would overflow the credit balance.', 'credit_overflow');

    const outcome = await transact(async (tx) => {
      let ship = await lockActiveShip(tx, request.user);
      const sale = await tx.npcSettlement.findUnique({ where: { nonce } });
      if (sale && (sale.playerId !== playerId || sale.kind !== NPC_SETTLEMENT.SALE)) return { refused: NONCE_CONFLICT };
      let split;
      let settled;
      if (!sale) {
        const { outcome: write } = await applyCargoWrite(tx, playerId, {
          leaseId: record.leaseId, sessionId: record.sessionId, seq: record.seq, lots: toStoredLots(record.remaining)
        });
        if (CARGO_REFUSALS[write]) return { refused: { status: 409, body: CARGO_REFUSALS[write] } };
        // No balance holds this, nor can the row store it.
        if (record.totalCredits > MAX_REWARD_CREDITS) throw new Rollback(overflow);
        const payroll = await payrollCrewOf(tx, playerId, ship);
        split = deductCrewRevenueShare(payroll, ship.traits, record.totalCredits);
        const credited = await changeCredits(tx, playerId, split.netCredits, {
          reason: CREDIT_REASONS.NPC_SALE, referenceId: nonce.toString('hex'),
          where: { credits: { lte: MAX_REWARD_CREDITS - split.netCredits } }
        });
        // Rolling the stored hold back too keeps the record creditable once the balance allows.
        if (credited === null) throw new Rollback(overflow);
        await tx.npcSettlement.create({
          data: {
            playerId, nonce, kind: NPC_SETTLEMENT.SALE, systemH3: record.systemH3,
            amountCredits: record.totalCredits, crewShareCredits: split.crewShareCredits,
            tradeId: record.tradeId, leaseId: record.leaseId, seq: BigInt(record.seq),
            items: toStoredLots(record.items), settledAtMs: BigInt(Date.now())
          }
        });
        settled = await recordCrewSettlement(tx, ship, payroll, {
          settlement: { kind: SETTLEMENT.CARGO_SALE }, payout: split
        });
        ship = { ...ship, crew: settled.crew };
      }
      const grossCredits = sale?.amountCredits ?? record.totalCredits;
      const crewShareCredits = sale?.crewShareCredits ?? split.crewShareCredits;
      return {
        body: {
          credits: await creditsOf(tx, playerId),
          total_credits: grossCredits,
          grossCredits,
          crewShareCredits,
          netCredits: grossCredits - crewShareCredits,
          ...(split && { crewPayouts: split.crewPayouts }),
          ...(settled?.effects.length && { crew_morale: settled.effects }),
          lots: await holdOf(tx, playerId),
          replayed: Boolean(sale)
        },
        // Morale moved: the token carries the crew as it now stands.
        ship: settled?.effects.length ? ship : null
      };
    });
    if (outcome.refused) return send(reply, outcome.refused);
    const { body, ship } = outcome;
    if (!ship) return body;
    const { ship_attributes: shipAttributes } =
      toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
    return { ...body, token: await reissueToken(fastify, request, shipAttributes, ship.factions) };
  }

  fastify.post('/npc/trade', { schema: tradeSchema, config: { docked: 'none' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const record = tradeRecordOf(request.body.tradeRecord);
    if (record.pilotId !== request.user.sub || !verifyTradeRecord(record, fastify.claimKey.key)) {
      return send(reply, refusal(403, 'The trade record is not valid for this pilot.', 'npc_trade_record_invalid'));
    }
    return record.side === NPC_TRADE_SIDE.BUY
      ? settlePurchase(request, reply, record)
      : settleSale(request, reply, record);
  });

  // A repaired merchant's reward: its credits, less the crew's share, the captain XP and standing derived from the
  // merchant's hull tier and colors, and the crew's morale, all once per nonce and once per rescue. A gift of trade
  // goods pays no credits here: the forced cargo manifest has already stored it, and it is sold at a station like any
  // other lot.
  fastify.post('/npc/rescue', { schema: rescueSchema, config: { docked: 'none' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const reward = request.body.rescueReward;
    if (reward.pilotId !== playerId || !verifyRescueReward(reward, fastify.claimKey.key)) {
      return send(reply, refusal(403, 'The rescue reward is not valid for this pilot.', 'npc_rescue_reward_invalid'));
    }
    const nonce = Buffer.from(reward.nonce, 'base64');
    const { rescueId, credits: grossCredits } = reward;

    const outcome = await transact(async (tx) => {
      let ship = await lockActiveShip(tx, request.user);
      const byNonce = await tx.npcSettlement.findUnique({ where: { nonce } });
      if (byNonce && (byNonce.playerId !== playerId || byNonce.kind !== NPC_SETTLEMENT.RESCUE || byNonce.rescueId !== rescueId)) {
        return { refused: NONCE_CONFLICT };
      }
      const settled = byNonce ?? await tx.npcSettlement.findUnique({ where: { playerId_rescueId: { playerId, rescueId } } });
      if (settled) {
        return {
          body: {
            credits: await creditsOf(tx, playerId),
            grossCredits: settled.amountCredits,
            crewShareCredits: settled.crewShareCredits,
            netCredits: settled.amountCredits - settled.crewShareCredits,
            giftItems: settled.items ?? [],
            captainXp: settled.captainXp,
            reputation: settled.factionId ? { factionId: settled.factionId, delta: settled.reputationDelta } : null,
            replayed: true
          },
          ship: null
        };
      }
      // No balance holds this, nor can the row store it.
      if (grossCredits > MAX_REWARD_CREDITS) return { refused: OVERFLOW };

      let split = { grossCredits: 0, crewShareCredits: 0, netCredits: 0, crewPayouts: [] };
      let settledEffects = [];
      if (grossCredits > 0) {
        const payroll = await payrollCrewOf(tx, playerId, ship);
        split = deductCrewRevenueShare(payroll, ship.traits, grossCredits);
        const credited = await changeCredits(tx, playerId, split.netCredits, {
          reason: CREDIT_REASONS.NPC_RESCUE, referenceId: nonce.toString('hex'),
          where: { credits: { lte: MAX_REWARD_CREDITS - split.netCredits } }
        });
        // Nothing is written yet, so the reward stays creditable once the balance allows.
        if (credited === null) return { refused: OVERFLOW };
        const crewSettled = await recordCrewSettlement(tx, ship, payroll, { settlement: { kind: SETTLEMENT.RESCUE }, payout: split });
        settledEffects = crewSettled.effects;
        ship = { ...ship, crew: crewSettled.crew };
      }
      const gratitude = await recordRescueGratitude(tx, ship, settledEffects);
      ship = { ...ship, crew: gratitude.crew };

      const captain = await awardCaptainXp(tx, ship.captain, RESCUE_CAPTAIN_XP[reward.merchantHullTier], { traits: ship.traits });

      let reputation = null;
      if (isFactionId(reward.merchantFaction)) {
        const factionId = reward.merchantFaction;
        const before = await adjustReputation(tx, playerId, factionId, 0);
        const standing = await adjustReputation(tx, playerId, factionId, RESCUE_STANDING_GAIN, { reason: LEDGER_REASONS.NPC_RESCUE });
        reputation = { factionId, delta: standing - before, standing };
      }

      const giftItems = toStoredLots(reward.giftItems);
      await tx.npcSettlement.create({
        data: {
          playerId, nonce, kind: NPC_SETTLEMENT.RESCUE, systemH3: reward.systemH3, amountCredits: grossCredits,
          crewShareCredits: split.crewShareCredits, items: giftItems, rescueId,
          merchantEntityId: reward.merchantEntityId, merchantHullTier: reward.merchantHullTier,
          factionId: reputation?.factionId ?? null, captainXp: captain.xpGained, reputationDelta: reputation?.delta ?? 0,
          settledAtMs: BigInt(Date.now())
        }
      });
      // The token carries the standings and the crew, so it is reissued when either moved.
      const moraleMoved = gratitude.effects.length > 0;
      if (reputation?.delta) ship = { ...ship, factions: await factionsClaim(tx, playerId) };
      return {
        body: {
          credits: await creditsOf(tx, playerId),
          grossCredits: split.grossCredits,
          crewShareCredits: split.crewShareCredits,
          netCredits: split.netCredits,
          crewPayouts: split.crewPayouts,
          giftItems,
          captainXp: captain.xpGained,
          captainLevel: captain.currentLevel,
          traitPointsAvailable: captain.traitPointsAvailable,
          reputation,
          ...(moraleMoved && { crew_morale: gratitude.effects }),
          replayed: false
        },
        ship: moraleMoved || reputation?.delta ? ship : null
      };
    });
    if (outcome.refused) return send(reply, outcome.refused);
    const { body, ship } = outcome;
    if (!ship) return body;
    const { ship_attributes: shipAttributes } =
      toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
    return { ...body, token: await reissueToken(fastify, request, shipAttributes, ship.factions) };
  });
}
