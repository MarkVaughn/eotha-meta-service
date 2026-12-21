import { SETTLEMENT_TRANSACTION } from '../../config/database.js';
import { StationHailIntent } from '../../lib/contracts/penalty/eotha/rtse/v1/simulation.js';
import { CREDIT_REASONS, changeCredits, nonceRef } from '../../lib/credits.js';
import { applyFinePayments, finesPayableAt, finesView } from '../../lib/customs-fines.js';
import { dockedReceiptRefusal, dockedReceiptSchema } from '../../lib/docked-receipt.js';
import { hailReceiptSchema, isHailReceiptFresh, verifyHailReceipt } from '../../lib/hail-receipt.js';
import { recordAuthorityUpdate } from '../../lib/penalty-settlement.js';
import { factionsClaim } from '../../lib/reputation.js';
import { lockActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { finesResponses, settleResponses } from '../../schemas/customs.js';
import { SECURITY } from '../../schemas/shared.js';

// Exactly one proof of where the fines are paid (eotha-contracts 1.57.0 CustomsSettleRequest, a oneof): a hail from
// space or a docking. Neither or both is a schema 400.
const settleSchema = {
  tags: ['customs'],
  summary: 'Pay customs fines',
  description: 'Pays every fine payable where a hail or docked receipt places the pilot, all or nothing. With nothing left to pay it succeeds and changes nothing.',
  security: SECURITY,
  response: settleResponses,
  body: {
    type: 'object',
    additionalProperties: false,
    oneOf: [{ required: ['hailReceipt'] }, { required: ['dockedReceipt'] }],
    properties: { hailReceipt: hailReceiptSchema, dockedReceipt: dockedReceiptSchema }
  }
};

const HAIL_REFUSALS = {
  hail_receipt_invalid: 'The hail receipt is not valid for this pilot.',
  hail_receipt_wrong_intent: 'The hail receipt was not issued to settle customs fines.',
  hail_receipt_expired: 'The hail receipt has expired. Hail the station again and retry.'
};

const finesSchema = {
  tags: ['customs'],
  summary: 'Unpaid customs fines',
  description: 'The customs fines the pilot owes and the lockouts they hold. Changes nothing.',
  security: SECURITY,
  response: finesResponses
};

export default async function customsRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  const balanceOf = async (db, playerId) => (await db.player.findUnique({ where: { id: playerId }, select: { credits: true } }))?.credits ?? 0;

  // Where the fines are paid, from the request's one receipt: `{ stationId, factionId, nonce }` (the station in
  // lowercase, `factionId` "" for an independent station, `nonce` in hex), or `{ refused: body }` (a 403) when the
  // receipt does not prove it. A hail receipt is the engine's SETTLE_CUSTOMS one (hail_intent 6, no other), of this
  // pilot, at most a minute old; the engine grants that hail whatever the pilot's standing, colors or lockouts, and
  // none of them is checked here either: a debt can always be paid. A docked receipt is any valid one of this pilot.
  // Stateless, so a refusal changes nothing.
  async function settledAt(request, nowMs) {
    const { hailReceipt, dockedReceipt } = request.body;
    const playerId = request.user.sub;
    if (dockedReceipt) {
      const refused = await dockedReceiptRefusal(dockedReceipt, { pilotId: playerId, publicKey: fastify.claimKey.key, db: prisma, nowMs, log: request.log });
      if (refused) return { refused };
      return { stationId: dockedReceipt.dockedEntityId.toLowerCase(), factionId: dockedReceipt.controllingFactionId, nonce: nonceRef(dockedReceipt.nonce) };
    }
    const code = hailReceipt.pilotId !== playerId || !verifyHailReceipt(hailReceipt, fastify.claimKey.key) ? 'hail_receipt_invalid'
      : hailReceipt.hailIntent !== StationHailIntent.STATION_HAIL_INTENT_SETTLE_CUSTOMS ? 'hail_receipt_wrong_intent'
        : !isHailReceiptFresh(hailReceipt, nowMs) ? 'hail_receipt_expired' : null;
    if (code) return { refused: { error: HAIL_REFUSALS[code], code } };
    return { stationId: hailReceipt.stationEntityId.toLowerCase(), factionId: hailReceipt.controllingFactionId, nonce: nonceRef(hailReceipt.nonce) };
  }

  // What the pilot owes: each assessed customs fine not yet paid, oldest first, with the station that assessed it, the
  // faction governing that station ("" for an independent one), the credits still owed and the end of the lockout the
  // station still holds (`lockout_until_ms`, 0 for none). Garnish lowers `owed_credits` as payouts arrive. Changes nothing.
  fastify.get('/customs/fines', { schema: finesSchema, config: { docked: 'none' } }, async (request) => {
    const playerId = request.user.sub;
    const fines = await finesView(prisma, playerId, Date.now());
    return {
      success: true,
      owed_credits: fines.reduce((sum, fine) => sum + fine.owed_credits, 0),
      fines,
      credits: await balanceOf(prisma, playerId)
    };
  });

  // Pays the pilot's assessed customs fines (eotha-contracts 1.57.0, "Customs fines and settling by hail") where a
  // signed receipt places the pilot: the unpaid fines of that station and, when it has a governing faction, of every
  // station of that faction. All or nothing: the whole sum leaves the balance, or 402 `customs_fine_unaffordable` and
  // nothing changes. In the same transaction the fines are marked paid, the customs lockout of each station they were
  // assessed at ends (a combat crime's lockout there runs on) and the pilot's authority revision rises; the answer
  // carries a reissued token without those lockouts, which the client re-authenticates its engine connection with.
  // With nothing left to pay it succeeds and changes nothing, so a repeat is harmless and a receipt is not single use.
  // Not held to the docked gate: a pilot pays what it owes whatever the dock thinks of it.
  fastify.post('/customs/settle', { schema: settleSchema, config: { docked: 'exempt' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const nowMs = Date.now();
    const place = await settledAt(request, nowMs);
    if (place.refused) return reply.code(403).send(place.refused);

    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const fines = await finesPayableAt(tx, playerId, place.stationId, place.factionId);
      const owed = fines.reduce((sum, fine) => sum + fine.owedCredits, 0);
      if (owed === 0) return { ship, paid: 0, stationIds: [] };
      const paid = await changeCredits(tx, playerId, -owed, { reason: CREDIT_REASONS.CUSTOMS_FINE_SETTLED, referenceId: place.nonce });
      if (paid === null) return { refused: { owed, credits: await balanceOf(tx, playerId) } };
      const { paidStationIds } = await applyFinePayments(
        tx, playerId, fines.map((fine) => ({ fine, paid: fine.owedCredits })), nowMs
      );
      await recordAuthorityUpdate(tx, fastify, playerId, { update: async () => {} }, nowMs);
      return { ship, paid: owed, stationIds: paidStationIds.sort() };
    }, SETTLEMENT_TRANSACTION);
    if (outcome.refused) {
      return reply.code(402).send({
        error: 'Not enough credits to pay the customs fines in full; owed_credits is their sum.',
        code: 'customs_fine_unaffordable',
        owed_credits: outcome.refused.owed,
        credits: outcome.refused.credits
      });
    }

    // Read after the commit so the token and balance are as the transaction left them; a failure here cannot undo it.
    const { ship } = outcome;
    const factions = await factionsClaim(prisma, playerId);
    return {
      success: true,
      paid_credits: outcome.paid,
      credits: await balanceOf(prisma, playerId),
      // The stations whose fines were paid: the customs lockout of each has ended.
      station_ids: outcome.stationIds,
      token: await reissueToken(fastify, request, toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew).ship_attributes, factions)
    };
  });
}
