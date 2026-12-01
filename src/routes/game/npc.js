// Settles NPC credit ransoms and merchant trade (eotha-contracts 1.27.0, "Credit ransoms and merchant trade"). The
// engine owns no credits: it signs what is to be spent or paid, the client relays it, and this service settles it, each
// request in one transaction under the pilot's lock.
import { MAX_REWARD_CREDITS } from '../../config/missions.js';
import { SETTLEMENT } from '../../config/crew-morale.js';
import { NPC_SETTLEMENT, NPC_SETTLEMENT_KIND, NPC_TRADE_SIDE } from '../../config/npc.js';
import { CARGO_REFUSALS, CARGO_WRITE, applyCargoWrite, currentLease, toStoredLots } from '../../lib/cargo.js';
import { deductCrewRevenueShare, oreSaleBonusCredits, payrollCrewOf, recordCrewSettlement } from '../../lib/crew.js';
import {
  ransomReceiptSchema,
  signSettlementVoucher,
  tradeRecordOf,
  tradeRecordSchema,
  verifyRansomReceipt,
  verifyTradeRecord
} from '../../lib/npc-settlement.js';
import { lockActiveShip, lockPilot, reissueToken, toLoadout } from '../../lib/ship.js';

const ransomSchema = {
  body: { type: 'object', required: ['ransomReceipt'], properties: { ransomReceipt: ransomReceiptSchema } }
};

const tradeSchema = {
  body: {
    type: 'object',
    required: ['tradeRecord'],
    // `deferCrewPay` applies to a SELL only, as on POST /game/cargo/sell.
    properties: { tradeRecord: tradeRecordSchema, deferCrewPay: { type: 'boolean', default: false } }
  }
};

const refusal = (status, error, code, extra = {}) => ({ status, body: { error, code, ...extra } });

const NONCE_CONFLICT = refusal(409, 'This record\'s nonce already settled something else.', 'npc_nonce_conflict');
const EXPIRED = refusal(409, 'The time to pay this has passed; nothing was debited.', 'npc_payment_expired');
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
async function debit(tx, playerId, amount) {
  // An amount past the 32-bit balance column is more than any pilot can hold.
  if (amount <= MAX_REWARD_CREDITS) {
    const { count } = await tx.player.updateMany({
      where: { id: playerId, credits: { gte: amount } },
      data: { credits: { decrement: amount } }
    });
    if (count === 1) return null;
  }
  const credits = await creditsOf(tx, playerId);
  return refusal(402, `Insufficient credits: this costs ${amount}, balance is ${credits}.`, 'insufficient_credits', {
    cost_credits: amount,
    credits
  });
}

export default async function npcRoutes(fastify) {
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
  fastify.post('/npc/ransom', { schema: ransomSchema, preHandler: fastify.requireClaimKey }, async (request, reply) => {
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
      const unaffordable = await debit(tx, playerId, amountCredits);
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
      const unaffordable = await debit(tx, playerId, record.totalCredits);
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

  // A sale to a merchant: paid once per nonce under the cargo fencing rule, and, like a station sale, with the
  // Quartermaster's bonus and less the crew's share. No station, so no amnesty and no domestic standing.
  async function settleSale(request, reply, record, deferCrewPay) {
    const playerId = request.user.sub;
    const nonce = Buffer.from(record.nonce, 'base64');
    const overflow = refusal(409, 'The sale would overflow the credit balance.', 'credit_overflow');

    const outcome = await transact(async (tx) => {
      let ship = await lockActiveShip(tx, request.user);
      const sale = await tx.npcSettlement.findUnique({ where: { nonce } });
      if (sale && (sale.playerId !== playerId || sale.kind !== NPC_SETTLEMENT.SALE)) return { refused: NONCE_CONFLICT };
      let split;
      let settled;
      let bonusCredits = 0;
      if (sale) {
        bonusCredits = Math.max(0, sale.amountCredits - record.totalCredits);
      } else {
        const { outcome: write } = await applyCargoWrite(tx, playerId, {
          leaseId: record.leaseId, sessionId: record.sessionId, seq: record.seq, lots: toStoredLots(record.remaining)
        });
        if (CARGO_REFUSALS[write]) return { refused: { status: 409, body: CARGO_REFUSALS[write] } };
        // No balance holds this, nor can the row store it. The Quartermaster's bonus is capped to the same bound.
        if (record.totalCredits > MAX_REWARD_CREDITS) throw new Rollback(overflow);
        const payroll = await payrollCrewOf(tx, playerId, ship);
        bonusCredits = oreSaleBonusCredits(ship.crew, record.totalCredits);
        split = deductCrewRevenueShare(payroll, ship.traits, record.totalCredits + bonusCredits, { deferred: deferCrewPay });
        const { count } = await tx.player.updateMany({
          where: { id: playerId, credits: { lte: MAX_REWARD_CREDITS - split.netCredits } },
          data: { credits: { increment: split.netCredits } }
        });
        // Rolling the stored hold back too keeps the record creditable once the balance allows.
        if (count !== 1) throw new Rollback(overflow);
        await tx.npcSettlement.create({
          data: {
            playerId, nonce, kind: NPC_SETTLEMENT.SALE, systemH3: record.systemH3,
            amountCredits: record.totalCredits + bonusCredits, crewShareCredits: split.crewShareCredits,
            tradeId: record.tradeId, leaseId: record.leaseId, seq: BigInt(record.seq),
            items: toStoredLots(record.items), settledAtMs: BigInt(Date.now())
          }
        });
        settled = await recordCrewSettlement(tx, ship, payroll, {
          settlement: { kind: SETTLEMENT.CARGO_SALE }, payout: split, deferred: deferCrewPay
        });
        ship = { ...ship, crew: settled.crew };
      }
      const grossCredits = sale?.amountCredits ?? record.totalCredits + bonusCredits;
      const crewShareCredits = sale?.crewShareCredits ?? split.crewShareCredits;
      return {
        body: {
          credits: await creditsOf(tx, playerId),
          total_credits: grossCredits,
          grossCredits,
          crewShareCredits,
          netCredits: grossCredits - crewShareCredits,
          ...(bonusCredits > 0 && { oreSaleBonusCredits: bonusCredits }),
          ...(split && { crewPayouts: split.crewPayouts }),
          ...(split?.deferredCrewShareCredits !== undefined && { deferredCrewShareCredits: split.deferredCrewShareCredits }),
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

  fastify.post('/npc/trade', { schema: tradeSchema, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const record = tradeRecordOf(request.body.tradeRecord);
    if (record.pilotId !== request.user.sub || !verifyTradeRecord(record, fastify.claimKey.key)) {
      return send(reply, refusal(403, 'The trade record is not valid for this pilot.', 'npc_trade_record_invalid'));
    }
    return record.side === NPC_TRADE_SIDE.BUY
      ? settlePurchase(request, reply, record)
      : settleSale(request, reply, record, request.body.deferCrewPay);
  });
}
