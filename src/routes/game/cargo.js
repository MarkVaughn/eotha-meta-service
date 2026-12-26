import { randomUUID } from 'node:crypto';
import { CARGO_MAX_LOTS } from '../../config/cargo.js';
import { MAX_REWARD_CREDITS } from '../../config/missions.js';
import {
  CARGO_REFUSALS,
  CARGO_WRITE,
  applyCargoWrite,
  cargoManifestSchema,
  currentLease,
  holdView,
  saleRecordSchema,
  toStoredLots,
  usedM3,
  verifyCargoManifest,
  verifySaleRecord
} from '../../lib/cargo.js';
import { SETTLEMENT } from '../../config/crew-morale.js';
import { amnestyFee } from '../../config/regulation.js';
import { deductCrewRevenueShare, oreSaleBonusCredits, payrollCrewOf, recordCrewSettlement } from '../../lib/crew.js';
import { lockActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import { stationLockoutRefusal } from '../../lib/customs.js';
import { dockedCargoRefusal, releaseHold } from '../../lib/docked-cargo.js';
import { MAX_ORE_OFFERS, dockedReceiptRefusal, dockedReceiptSchema } from '../../lib/docked-receipt.js';
import { recordCrewDock } from '../../lib/crew-docking.js';
import { awardDomesticOre, domesticOre, needsStationProof } from '../../lib/domestic-sale.js';
import { planExportClearance } from '../../lib/export-toll.js';
import { runningMiningPermit } from '../../lib/mining-permits.js';
import { boughtLot, orePriceCredits, recordBoughtOre, withholdBoughtOre } from '../../lib/ore-purchase.js';
import { mergeLots } from '../../lib/refine.js';
import { factionsClaim } from '../../lib/reputation.js';
import { CREDIT_REASONS, changeCredits, nonceRef } from '../../lib/credits.js';
import { addSharedSchemas } from '../../schemas/index.js';
import {
  holdResponses, leaseResponses, manifestResponses, sellResponses, buyResponses, clearExportResponses
} from '../../schemas/cargo.js';
import { SECURITY } from '../../schemas/shared.js';

const manifestSchema = {
  tags: ['cargo'],
  summary: 'Store a cargo manifest',
  description: 'Stores a snapshot of the hold the engine signed. A stale snapshot of the same lineage changes nothing (applied false).',
  security: SECURITY,
  response: manifestResponses,
  body: { type: 'object', required: ['manifest'], properties: { manifest: cargoManifestSchema } }
};

const sellSchema = {
  tags: ['cargo'],
  summary: 'Sell cargo',
  description: 'Credits a sale record the engine signed, once per nonce, less the crew\'s share, and stores what remains in the hold. A repeat answers the first sale with the current balance.',
  security: SECURITY,
  response: sellResponses,
  body: {
    type: 'object',
    required: ['saleRecord'],
    // `deferCrewPay` takes the whole sale and owes the crew their cut (see POST /game/crew/pay-arrears).
    properties: { saleRecord: saleRecordSchema, deferCrewPay: { type: 'boolean', default: false }, dockedReceipt: dockedReceiptSchema }
  }
};

// Selling is exempt from the docked gate: a pilot who cannot pay the guild shipyard's berth sells there to raise it.
// A station lockout still refuses the sale, checked by the route itself.
const SELL_EXEMPT = { docked: 'exempt' };

// `dockedReceipt` is optional in the schema so that the route answers its absence with the coded 403.
const clearExportSchema = {
  tags: ['cargo'],
  summary: 'Pay the export toll',
  description: 'Pays the toll on the ore mined in the docked system and marks it cleared for export, in a new cargo lease; reconnect the engine with the answered token.',
  security: SECURITY,
  response: clearExportResponses,
  body: { type: 'object', additionalProperties: false, properties: { dockedReceipt: dockedReceiptSchema } }
};

// The offer is named by its place in the receipt's signed `oreOffers`; nothing about the ore or its price is the client's.
const buySchema = {
  tags: ['cargo'],
  summary: 'Buy ore at a dock',
  description: 'Buys from an ore offer of the docked receipt and stows the ore in a new cargo lease; reconnect the engine with the answered token.',
  security: SECURITY,
  response: buyResponses,
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['offerIndex', 'unitsMilli'],
    properties: {
      offerIndex: { type: 'integer', minimum: 0, maximum: MAX_ORE_OFFERS - 1 },
      unitsMilli: { type: 'integer', minimum: 1, maximum: 4_294_967_295 },
      dockedReceipt: dockedReceiptSchema
    }
  }
};

const STATION_PROOF_REFUSALS = Object.freeze({
  missing: { error: 'Selling ore poached from a faction system needs a docked receipt for the station.', code: 'docked_receipt_required' },
  wrong: { error: 'The docked receipt is for another station than the sale.', code: 'docked_receipt_wrong_station' }
});

const OVERFLOW = Symbol('credit-overflow');

// The fencing position and hold an engine record carries, as `applyCargoWrite` takes it.
const writeOf = (record, lots) => ({ leaseId: record.leaseId, sessionId: record.sessionId, seq: record.seq, lots });

const holdSchema = {
  tags: ['cargo'],
  summary: 'The stored hold',
  description: 'The hold as this service stores it, for display while no engine session is connected.',
  security: SECURITY,
  response: holdResponses
};

const leaseSchema = {
  tags: ['cargo'],
  summary: 'Take a cargo lease',
  description: 'Issues a new cargo lease, which fences every earlier one, and a token carrying it; the engine loads the hold from that token.',
  security: SECURITY,
  response: leaseResponses
};

export default async function cargoRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  // The stored hold, for display while no engine session is connected.
  fastify.get('/cargo', { schema: holdSchema, config: { docked: 'none' } }, async (request) => holdView(await currentLease(prisma, request.user.sub)));

  // Issues a new lease, which fences every earlier one, and a token carrying it: the engine loads
  // the hold from the token's `cargo` claim when a connection begins with it.
  fastify.post('/cargo/lease', { schema: leaseSchema, config: { docked: 'none' } }, async (request) => {
    const playerId = request.user.sub;
    const { ship, lease } = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const previous = await currentLease(tx, playerId);
      const lease = await tx.cargoLease.create({
        data: {
          id: randomUUID(),
          playerId,
          generation: (previous?.generation ?? 0) + 1,
          lots: previous?.lots ?? []
        }
      });
      return { ship, lease };
    });

    const { ship_attributes: shipAttributes } = toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
    const token = await reissueToken(fastify, request, shipAttributes, ship.factions, { cargo: { lease_id: lease.id, lots: lease.lots } });
    return { token, cargo: holdView(lease) };
  });

  // A signed snapshot of the hold. Applied, it becomes the stored hold; a stale snapshot of the same
  // lineage changes nothing.
  fastify.post('/cargo/manifest', { schema: manifestSchema, config: { docked: 'none' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const { manifest } = request.body;
    if (manifest.pilotId !== request.user.sub || !verifyCargoManifest(manifest, fastify.claimKey.key)) {
      return reply.code(403).send({ error: 'The cargo manifest is not valid for this pilot.', code: 'cargo_manifest_invalid' });
    }

    const { outcome } = await prisma.$transaction(async (tx) => {
      await lockActiveShip(tx, request.user);
      return applyCargoWrite(tx, request.user.sub, writeOf(manifest, toStoredLots(manifest.lots)));
    });
    if (CARGO_REFUSALS[outcome]) return reply.code(409).send(CARGO_REFUSALS[outcome]);
    return { applied: outcome === CARGO_WRITE.APPLIED };
  });

  // A signed sale: credits `totalCredits` (plus the active Quartermaster's bonus) less the crew's share
  // once, keyed by its nonce, and stores the remaining hold in the same transaction. A replay answers
  // with the first sale, its bonus and split and the current balance.
  fastify.post('/cargo/sell', { schema: sellSchema, config: SELL_EXEMPT, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const { saleRecord, deferCrewPay, dockedReceipt } = request.body;
    if (dockedReceipt) {
      const refused = await dockedReceiptRefusal(dockedReceipt, { pilotId: playerId, publicKey: fastify.claimKey.key, db: prisma, nowMs: Date.now(), log: request.log });
      if (refused) return reply.code(403).send(refused);
      const lockout = await stationLockoutRefusal(prisma, playerId, dockedReceipt.dockedEntityId, Date.now());
      if (lockout) return reply.code(403).send(lockout);
    }
    // The sale is made at the station the record names, whatever receipt (if any) came with it.
    const saleLockout = await stationLockoutRefusal(prisma, playerId, saleRecord.stationId, Date.now());
    if (saleLockout) return reply.code(403).send(saleLockout);
    if (saleRecord.pilotId !== playerId || !verifySaleRecord(saleRecord, fastify.claimKey.key)) {
      return reply.code(403).send({ error: 'The sale record is not valid for this pilot.', code: 'sale_record_invalid' });
    }
    const nonce = Buffer.from(saleRecord.nonce, 'base64');
    const nowMs = Date.now();
    // What the docked receipt proves about the station the sale is made at: its system and the faction governing
    // it. A receipt for another station proves nothing about this one.
    const station = dockedReceipt && dockedReceipt.dockedEntityId === saleRecord.stationId.toLowerCase()
      ? { systemH3: dockedReceipt.systemH3, factionId: dockedReceipt.controllingFactionId }
      : null;

    let outcome;
    try {
      outcome = await prisma.$transaction(async (tx) => {
        let ship = await lockActiveShip(tx, request.user);
        // The lock serialises this lookup with every other sale of the pilot's.
        const sale = await tx.cargoSale.findUnique({ where: { nonce } });
        if (sale && sale.playerId !== playerId) {
          return { refusal: { error: 'Another pilot already redeemed this sale nonce.', code: 'sale_nonce_conflict' } };
        }
        // Poached ore of a faction's system is sold only with proof of the station it is sold at, or the amnesty
        // could be dodged by leaving the receipt out. A replay is exempt: it credits nothing.
        if (!sale && !station && needsStationProof(saleRecord.items)) {
          return dockedReceipt ? { forbidden: STATION_PROOF_REFUSALS.wrong } : { forbidden: STATION_PROOF_REFUSALS.missing };
        }
        let split;
        let settled;
        let docking;
        let bonusCredits = 0;
        let amnestyCredits = 0;
        let domesticReputation = 0;
        if (!sale) {
          const { outcome: write } = await applyCargoWrite(tx, playerId, writeOf(saleRecord, toStoredLots(saleRecord.remaining)));
          if (CARGO_REFUSALS[write]) return { refusal: CARGO_REFUSALS[write] };
          const domestic = domesticOre(saleRecord.items, station);
          // The amnesty (design-factions §7.3): poached ore sold where it was mined is not seized, the permit it
          // should have had, doubled, plus a late surcharge comes off the proceeds instead (for a pilot flying the rival's
          // colors, the rival colors fine), never more than the proceeds.
          // A pilot who holds a permit for the system now has paid it and owes nothing.
          if (domestic.poached && !await runningMiningPermit(tx, playerId, station.systemH3, nowMs)) {
            const fee = amnestyFee(ship.factions[station.factionId], station.factionId, ship.factions.active_colors);
            amnestyCredits = Math.min(fee, saleRecord.totalCredits);
          }
          const proceeds = saleRecord.totalCredits - amnestyCredits;
          // The crew aboard take their share of the proceeds; the pilot is credited the rest.
          // Guarded increment; throwing rolls back the stored hold with it, so the record stays
          // creditable once the balance allows.
          const payroll = await payrollCrewOf(tx, playerId, ship);
          // The bonus of the Quartermaster, pilot quirk and captain skill is on top of the proceeds, so the crew share it too.
          bonusCredits = oreSaleBonusCredits(ship.crew, proceeds, ship.traits);
          split = deductCrewRevenueShare(payroll, ship.traits, proceeds + bonusCredits, { deferred: deferCrewPay });
          const credited = await changeCredits(tx, playerId, split.netCredits, {
            reason: CREDIT_REASONS.CARGO_SALE, referenceId: nonce.toString('hex'),
            where: { credits: { lte: MAX_REWARD_CREDITS - split.netCredits } }
          });
          if (credited === null) throw OVERFLOW;
          // Domestic ore earns the governing faction's standing (one point per 50 units), once per sale.
          const earningMilli = await withholdBoughtOre(tx, playerId, domestic.legal);
          if (earningMilli > 0) {
            domesticReputation = await awardDomesticOre(tx, playerId, station.factionId, earningMilli, ship.factions[station.factionId]);
          }
          await tx.cargoSale.create({
            data: {
              playerId,
              nonce,
              leaseId: saleRecord.leaseId,
              seq: BigInt(saleRecord.seq),
              stationId: saleRecord.stationId,
              items: toStoredLots(saleRecord.items),
              totalCredits: proceeds + bonusCredits,
              crewShareCredits: split.crewShareCredits,
              amnestyCredits,
              domesticReputation,
              soldAtMs: BigInt(saleRecord.soldAtMs)
            }
          });
          settled = await recordCrewSettlement(tx, ship, payroll, {
            settlement: { kind: SETTLEMENT.CARGO_SALE }, payout: split, deferred: deferCrewPay
          });
          ship = { ...ship, crew: settled.crew };
          if (dockedReceipt) ({ ship, docking } = await recordCrewDock(tx, ship, dockedReceipt, { payoutSettled: true }));
          // The token carries the standings, so it is reissued with them as they now stand.
          if (domesticReputation !== 0) ship = { ...ship, factions: await factionsClaim(tx, playerId) };
        } else {
          amnestyCredits = sale.amnestyCredits;
          domesticReputation = sale.domesticReputation;
        }
        const player = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
        const { lots } = holdView(await currentLease(tx, playerId));
        // `total_credits` is the gross credited: the signed total less the amnesty, and the Quartermaster's bonus,
        // which a replay finds as what the stored gross holds beyond the signed total less the amnesty. A replay
        // does not list the crew's payouts: only the total share is kept with the sale.
        const grossCredits = sale?.totalCredits ?? saleRecord.totalCredits - amnestyCredits + bonusCredits;
        if (sale) bonusCredits = Math.max(0, sale.totalCredits - (saleRecord.totalCredits - amnestyCredits));
        const crewShareCredits = sale?.crewShareCredits ?? split.crewShareCredits;
        return {
          credits: player.credits,
          total_credits: grossCredits,
          grossCredits,
          crewShareCredits,
          netCredits: grossCredits - crewShareCredits,
          ...(bonusCredits > 0 && { oreSaleBonusCredits: bonusCredits }),
          ...(amnestyCredits > 0 && { amnestyCredits }),
          ...(domesticReputation !== 0 && { domesticReputation }),
          ...(split && { crewPayouts: split.crewPayouts }),
          ...(split?.deferredCrewShareCredits !== undefined && { deferredCrewShareCredits: split.deferredCrewShareCredits }),
          ...(settled?.effects.length && { crew_morale: settled.effects, ship }),
          ...(docking && { docking, ship }),
          ...(domesticReputation !== 0 && !sale && { ship }),
          lots,
          replayed: Boolean(sale)
        };
      });
    } catch (err) {
      if (err !== OVERFLOW) throw err;
      return reply.code(409).send({ error: 'The sale would overflow the credit balance.', code: 'credit_overflow' });
    }
    if (outcome.forbidden) return reply.code(403).send(outcome.forbidden);
    if (outcome.refusal) return reply.code(409).send(outcome.refusal);
    // Morale moved: the token carries the crew as it now stands.
    const { ship, ...body } = outcome;
    return ship ? {
      ...body,
      token: await reissueToken(fastify, request, toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew).ship_attributes, ship.factions)
    } : body;
  });

  // Buys ore a dock offers in its signed docked receipt: charges the signed price and stows the lot in a new cargo lease,
  // carried by a reissued token like a refiner drop-off's. The offer limits one purchase and is not depleted, so every
  // request buys again. A client relays its last manifest first, or what it mined since is lost with the old lease.
  fastify.post('/cargo/buy', { schema: buySchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const { dockedReceipt, offerIndex, unitsMilli } = request.body;
    const refused = await dockedCargoRefusal(fastify, request, {
      missing: 'Buying ore requires a current docked receipt from the engine.', nowMs: Date.now()
    });
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const offer = dockedReceipt.oreOffers?.[offerIndex];
    if (!offer) return reply.code(409).send({ error: 'This dock makes no such ore offer.', code: 'ore_offer_not_found' });
    if (unitsMilli > offer.unitsMilli) {
      return reply.code(409).send({
        error: 'The dock sells less than that in one purchase.', code: 'ore_offer_exceeded', max_units_milli: offer.unitsMilli
      });
    }
    const bought = boughtLot(offer, unitsMilli, dockedReceipt);
    const costCredits = orePriceCredits(offer, unitsMilli);

    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const previous = await currentLease(tx, playerId);
      const lots = mergeLots(previous?.lots ?? [], [bought]);
      const { ship_attributes: attributes } = toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
      if (lots.length > CARGO_MAX_LOTS || usedM3(lots) > attributes.cargo_capacity_m3) {
        return { refusal: [409, { error: 'The hold has no room for that much ore.', code: 'cargo_hold_full' }] };
      }
      const paid = await changeCredits(tx, playerId, -costCredits, {
        reason: CREDIT_REASONS.ORE_PURCHASE, referenceId: nonceRef(dockedReceipt.nonce)
      });
      const { credits } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
      if (paid === null) {
        return { refusal: [402, { error: 'Not enough credits for that ore.', code: 'ore_unaffordable', cost_credits: costCredits, credits }] };
      }
      await recordBoughtOre(tx, playerId, bought);
      return { purchase: { ...bought, cost_credits: costCredits }, credits, ...await releaseHold(fastify, tx, request, ship, previous, lots) };
    });
    if (outcome.refusal) return reply.code(outcome.refusal[0]).send(outcome.refusal[1]);
    return outcome;
  });

  // Pays the export toll on the ore in the stored hold that was mined in the system of the station the pilot is docked
  // at, which that system's faction regulates, and marks it EXPORT_CLEARED (design-factions §7.3). The toll is a share of
  // the ore's baseline market value that follows the pilot's standing with the faction, read under the pilot's lock.
  // Ore that is already cleared, was mined elsewhere or under a permit needs no clearing and is left alone.
  //
  // The cleared hold becomes a new lease, like POST /game/cargo/lease, and the answer carries the token with its
  // `cargo` claim: a lease that merely changed in place would be overwritten by the engine session's next record, which
  // still holds the ore uncleared. The client reconnects with the token, which fences the old session out.
  fastify.post('/cargo/clear-export', { schema: clearExportSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const { dockedReceipt } = request.body;
    const refused = await dockedCargoRefusal(fastify, request, {
      missing: 'Clearing an export requires a current docked receipt from the engine.', nowMs: Date.now()
    });
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const { systemH3, controllingFactionId: factionId } = dockedReceipt;
    if (!factionId) {
      return reply.code(409).send({ error: 'This station is in an independent system, which levies no export toll.', code: 'export_not_regulated' });
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const previous = await currentLease(tx, playerId);
      const plan = planExportClearance(previous?.lots ?? [], {
        systemH3, factionId, standing: ship.factions[factionId], activeColors: ship.factions.active_colors
      });
      if (plan.cleared === 0) {
        return { refusal: { error: 'The hold has no ore from this system awaiting export clearance.', code: 'nothing_to_clear' } };
      }
      if (plan.tollCredits > 0) {
        const paid = await changeCredits(tx, playerId, -plan.tollCredits, {
          reason: CREDIT_REASONS.EXPORT_TOLL, referenceId: nonceRef(dockedReceipt.nonce)
        });
        if (paid === null) {
          const { credits } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
          return { refusal: { error: 'Not enough credits for the export toll.', code: 'toll_unaffordable', toll_credits: plan.tollCredits, credits } };
        }
      }
      const { credits } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
      return { plan, credits, ...await releaseHold(fastify, tx, request, ship, previous, plan.lots) };
    });
    if (outcome.refusal) return reply.code(outcome.refusal.code === 'toll_unaffordable' ? 402 : 409).send(outcome.refusal);

    const { plan, credits, cargo, token } = outcome;
    return {
      success: true,
      system_h3: systemH3,
      faction_id: factionId,
      cleared_lots: plan.cleared,
      value_credits: plan.valueCredits,
      toll_bp: plan.tollBp,
      toll_credits: plan.tollCredits,
      credits,
      cargo,
      token
    };
  });
}
