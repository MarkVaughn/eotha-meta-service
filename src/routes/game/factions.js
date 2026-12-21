import { effectiveMorale, withFlyingColors } from '../../config/crew.js';
import { moraleBand } from '../../config/crew-morale.js';
import { FACTION_IDS, FLYING_COLORS_MIN_REP, rivalFaction } from '../../config/factions.js';
import { HAIL_INTENT_REQUEST_MINING_PERMIT, MINING_VIOLATION_MAX_FUTURE_SKEW_MS, miningPermitCost, standingTier } from '../../config/regulation.js';
import { dockedGateRefusal } from '../../lib/docked-gate.js';
import { stationLockoutRefusal } from '../../lib/customs.js';
import { dockedReceiptRefusal, dockedReceiptSchema } from '../../lib/docked-receipt.js';
import { hailReceiptSchema, isHailReceiptFresh, verifyHailReceipt } from '../../lib/hail-receipt.js';
import { activeMiningPermits, grantMiningPermit, permitView, redeemedMiningPermit } from '../../lib/mining-permits.js';
import { redeemTraineePermit } from '../../lib/onboarding.js';
import { miningViolationSchema, verifyMiningViolation } from '../../lib/mining-violation.js';
import { factionsClaim, renounceParagon, standingsOf } from '../../lib/reputation.js';
import { lockActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import { settleMiningViolation } from '../../lib/penalty-settlement.js';
import { CREDIT_REASONS, changeCredits } from '../../lib/credits.js';
import { addSharedSchemas } from '../../schemas/index.js';
import {
  colorsResponses, renounceResponses, permitsResponses, permitResponses, violationResponses
} from '../../schemas/factions.js';
import { SECURITY } from '../../schemas/shared.js';

// `dockedReceipt` is optional in both schemas on purpose: the routes answer its absence with the
// coded 403 `docked_receipt_required` rather than a generic schema 400.
const colorsSchema = {
  tags: ['factions'],
  summary: 'Fly or strike a faction\'s colors',
  description: 'While docked, flies a faction\'s colors (which needs standing with it) or, with a null factionId, strikes them.',
  security: SECURITY,
  response: colorsResponses,
  body: {
    type: 'object',
    required: ['factionId'],
    additionalProperties: false,
    properties: {
      // null stops flying colors.
      factionId: { enum: [...FACTION_IDS, null] },
      dockedReceipt: dockedReceiptSchema
    }
  }
};

const renounceSchema = {
  tags: ['factions'],
  summary: 'Renounce Paragon standing',
  description: 'While docked, gives up Paragon standing with a faction so another may reach it.',
  security: SECURITY,
  response: renounceResponses,
  body: {
    type: 'object',
    required: ['currentParagonFactionId'],
    additionalProperties: false,
    properties: {
      currentParagonFactionId: { type: 'string', enum: FACTION_IDS },
      dockedReceipt: dockedReceiptSchema
    }
  }
};

// Exactly one proof of where the permit is bought (eotha-contracts MiningPermitRequest, a oneof): a hail from space or,
// since 1.41.0, a docking. Neither or both is a schema 400.
const permitSchema = {
  tags: ['factions'],
  summary: 'Buy a mining permit',
  description: 'Buys a two hour permit for the system of the station a hail receipt or a docked receipt names (exactly one). A receipt is redeemed once.',
  security: SECURITY,
  response: permitResponses,
  body: {
    type: 'object',
    additionalProperties: false,
    oneOf: [{ required: ['hailReceipt'] }, { required: ['dockedReceipt'] }],
    properties: { hailReceipt: hailReceiptSchema, dockedReceipt: dockedReceiptSchema }
  }
};

const violationSchema = {
  tags: ['factions'],
  summary: 'Settle a mining violation',
  description: 'Applies a violation notice the engine signed: standing lost and a customs citation. A repeat applies nothing.',
  security: SECURITY,
  response: violationResponses,
  body: {
    type: 'object',
    required: ['notice'],
    additionalProperties: false,
    properties: { notice: miningViolationSchema }
  }
};

const MESSAGES = {
  docked_receipt_required: 'Changing faction standing or colors requires a current docked receipt from the engine.',
  docked_receipt_invalid: 'The docked receipt is not valid for this pilot.',
  insufficient_reputation: `Flying a faction's colors requires a standing of at least ${FLYING_COLORS_MIN_REP} with it.`,
  not_paragon: 'The pilot is not the Paragon of this faction.',
  hail_receipt_invalid: 'The hail receipt is not valid for this pilot.',
  hail_receipt_wrong_intent: 'The hail receipt was not issued for a mining permit.',
  hail_receipt_expired: 'The hail receipt has expired. Hail the station again and retry.',
  docked_receipt_expired: 'The docked receipt has expired. Request a new one and retry.',
  permit_not_required: 'An independent system needs no mining permit.',
  permit_denied_hostile: 'The faction will not sell a mining permit to a pilot it holds hostile.',
  permit_denied_enemy_colors: "The faction will not sell a mining permit to a pilot flying its rival's colors.",
  permit_unaffordable: 'Not enough credits for the mining permit.',
  mining_violation_invalid: 'The mining violation notice is not valid for this pilot.'
};
const STATUS = {
  insufficient_reputation: 403, not_paragon: 409, hail_receipt_invalid: 403, hail_receipt_wrong_intent: 403,
  hail_receipt_expired: 403, docked_receipt_invalid: 403, docked_receipt_expired: 403, permit_not_required: 409,
  permit_denied_hostile: 403, permit_denied_enemy_colors: 403, permit_unaffordable: 402, mining_violation_invalid: 403
};

// `{ error: <code>, message, ...details }`, the shape the faction routes answer refusals with.
const refusal = ({ code, ...details }) => ({ error: code, message: MESSAGES[code], ...details });

const permitsSchema = {
  tags: ['factions'],
  summary: 'Mining permits',
  description: 'The pilot\'s mining permits that still run.',
  security: SECURITY,
  response: permitsResponses
};

export default async function factionsRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  // Stateless, so a refusal changes nothing: the engine vouches the pilot is docked right now, and the docked gate (a
  // station lockout, an unpaid guild shipyard berth) lets the dock do business with them. An expired receipt is
  // answered like a missing one: either way the client must fetch a fresh one. The refusal is `[status, body]`, or null.
  async function receiptRefusal(request) {
    const { dockedReceipt } = request.body;
    if (!dockedReceipt) return [403, refusal({ code: 'docked_receipt_required' })];
    const refused = await dockedReceiptRefusal(dockedReceipt, {
      pilotId: request.user.sub,
      publicKey: fastify.claimKey.key,
      db: prisma,
      nowMs: Date.now(),
      log: request.log
    });
    if (refused) return [403, refusal({ code: refused.code === 'docked_receipt_expired' ? 'docked_receipt_required' : refused.code })];
    return dockedGateRefusal(request, prisma, dockedReceipt);
  }

  const tokenFor = (request, ship, factions) =>
    reissueToken(fastify, request, toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew).ship_attributes, factions);

  // Flies a faction's colors (standing at least FLYING_COLORS_MIN_REP with it), or with a null
  // `factionId` stops, and answers with a token carrying the new `factions.active_colors`. The crew's
  // morale is not touched: while the colors fly, the crew aboard who are loyal to the faction act at
  // +10 morale and those who are not at -10 (withFlyingColors), applied on read, so the token's ship
  // attributes are signed from the shifted crew and stopping the colors lifts it. `crew_morale` lists
  // each member the colors shift.
  fastify.post('/factions/colors', { schema: colorsSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const refused = await receiptRefusal(request);
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const { factionId } = request.body;
    const playerId = request.user.sub;

    // The pilot's lock serialises the standing check with every change to it.
    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const current = factionId && ship.factions[factionId];
      if (factionId && current < FLYING_COLORS_MIN_REP) {
        return { refused: { code: 'insufficient_reputation', required: FLYING_COLORS_MIN_REP, current } };
      }
      await tx.player.update({ where: { id: playerId }, data: { activeColorsFactionId: factionId } });
      return { ship: { ...ship, crew: withFlyingColors(ship.crew, factionId) }, factions: { ...ship.factions, active_colors: factionId } };
    });
    if (outcome.refused) return reply.code(STATUS[outcome.refused.code]).send(refusal(outcome.refused));
    const crewMorale = outcome.ship.crew.filter((member) => member.colorsMoraleShift).map((member) => ({
      crewId: member.id,
      crewClass: member.crewClass,
      morale: member.morale,
      effectiveMorale: effectiveMorale(member),
      moraleBand: moraleBand(effectiveMorale(member), member.quirkId),
      moraleShift: effectiveMorale(member) - member.morale
    }));
    return {
      success: true,
      active_colors: factionId,
      factions: outcome.factions,
      ...(crewMorale.length > 0 && { crew_morale: crewMorale }),
      token: await tokenFor(request, outcome.ship, outcome.factions)
    };
  });

  // Gives up Paragon standing with a faction: it drops to NON_PARAGON_CAP_WHEN_PARAGON_ACTIVE, so
  // another faction may reach Paragon. Logged as RENOUNCE_PARAGON in the ReputationLedger.
  fastify.post('/factions/renounce-paragon', { schema: renounceSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const refused = await receiptRefusal(request);
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const factionId = request.body.currentParagonFactionId;
    const playerId = request.user.sub;

    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const { renounced, current } = await renounceParagon(tx, playerId, factionId);
      if (renounced === undefined) return { refused: { code: 'not_paragon', factionId, current } };
      return { ship, standing: renounced, factions: await factionsClaim(tx, playerId) };
    });
    if (outcome.refused) return reply.code(STATUS[outcome.refused.code]).send(refusal(outcome.refused));
    return {
      success: true,
      [`${factionId}Score`]: outcome.standing,
      factions: outcome.factions,
      token: await tokenFor(request, outcome.ship, outcome.factions)
    };
  });

  // The pilot's mining permits that still run.
  fastify.get('/factions/mining-permits', { schema: permitsSchema, config: { docked: 'none' } }, async (request) => {
    const permits = await activeMiningPermits(prisma, request.user.sub, Date.now());
    return { permits: permits.map(permitView) };
  });

  // Where a permit purchase is made, from its hail receipt: `{ stationId, systemH3, factionId, nonce }` (`nonce` in hex),
  // or `{ failure: { code } }` when the receipt does not prove it. Stateless, so a refusal changes nothing.
  function hailedPurchase(hailReceipt, playerId, nowMs) {
    if (hailReceipt.pilotId !== playerId || !verifyHailReceipt(hailReceipt, fastify.claimKey.key)) return { failure: { code: 'hail_receipt_invalid' } };
    if (hailReceipt.hailIntent !== HAIL_INTENT_REQUEST_MINING_PERMIT) return { failure: { code: 'hail_receipt_wrong_intent' } };
    if (!isHailReceiptFresh(hailReceipt, nowMs)) return { failure: { code: 'hail_receipt_expired' } };
    const { stationEntityId: stationId, systemH3, controllingFactionId: factionId, nonce } = hailReceipt;
    return { stationId, systemH3, factionId, nonce: Buffer.from(nonce, 'base64').toString('hex') };
  }

  // The same from a docked receipt (eotha-contracts 1.41.0): the dock is the station and its system and governing
  // faction are the permit's. Its nonce makes each receipt unique, so it keys the redemption as a hail receipt's does.
  async function dockedPurchase(dockedReceipt, request, nowMs) {
    const refused = await dockedReceiptRefusal(dockedReceipt, { pilotId: request.user.sub, publicKey: fastify.claimKey.key, db: prisma, nowMs, log: request.log });
    if (refused) return { failure: { code: refused.code } };
    const { dockedEntityId: stationId, systemH3, controllingFactionId: factionId, nonce } = dockedReceipt;
    return { stationId, systemH3, factionId, nonce: Buffer.from(nonce, 'base64').toString('hex') };
  }

  // Buys a 2 hour mining permit for the system of the station a signed receipt names: a hail receipt (the pilot hailed
  // that station from space, within range) or a docked receipt (the pilot is docked there, and buys it at the
  // dock's official building or concourse terminal; rooms are presentation and gate nothing here). The engine vouches
  // for either; the price and term are the same. The price follows the pilot's standing with the faction governing
  // the system, read under the pilot's lock rather than from the token. The refusals are the ones a hail meets,
  // checked from this service's own records: Hostile standing or worse, flying the colors of that faction's rival, or
  // a station lockout there. Each receipt is redeemed once (by its nonce, so also across the permit's expiry): a
  // repeat of it is answered with its first result, uncharged, while a further receipt buys the permit again,
  // renewing one that still runs to 2 hours from now.
  fastify.post('/factions/mining-permit', { schema: permitSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const { hailReceipt, dockedReceipt } = request.body;
    const nowMs = Date.now();
    const fail = (code, details) => reply.code(STATUS[code]).send(refusal({ code, ...details }));

    const purchase = hailReceipt ? hailedPurchase(hailReceipt, playerId, nowMs) : await dockedPurchase(dockedReceipt, request, nowMs);
    if (purchase.failure) return fail(purchase.failure.code);
    // Bought while docked, the docked gate; hailed from space, the station's lockout alone.
    const gated = dockedReceipt
      ? await dockedGateRefusal(request, prisma, dockedReceipt, { nowMs })
      : await stationLockoutRefusal(prisma, playerId, purchase.stationId, nowMs).then((lockout) => lockout && [403, lockout]);
    if (gated) return reply.code(gated[0]).send(gated[1]);
    const { systemH3, factionId, nonce } = purchase;
    if (!factionId) return fail('permit_not_required', { system_h3: systemH3 });

    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const redeemed = await redeemedMiningPermit(tx, playerId, nonce);
      if (redeemed) return { ship, permit: redeemed, cost: 0, replayed: true };
      const standing = ship.factions[factionId];
      const activeColors = ship.factions.active_colors;
      let cost = miningPermitCost(standing, factionId, activeColors);
      if (cost === null) return { refused: { code: 'permit_denied_hostile', faction_id: factionId, standing, tier: standingTier(standing) } };
      if (activeColors != null && activeColors === rivalFaction(factionId)) {
        return { refused: { code: 'permit_denied_enemy_colors', faction_id: factionId, active_colors: activeColors } };
      }
      // Onboarding M1 gives a new pilot's first permit free.
      if (cost > 0 && await redeemTraineePermit(tx, playerId)) cost = 0;
      if (cost > 0) {
        const paid = await changeCredits(tx, playerId, -cost, { reason: CREDIT_REASONS.MINING_PERMIT, referenceId: nonce });
        if (paid === null) {
          const { credits } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
          return { refused: { code: 'permit_unaffordable', cost_credits: cost, credits } };
        }
      }
      const permit = await grantMiningPermit(tx, playerId, systemH3, factionId, nowMs, nonce);
      return { ship, permit, cost, replayed: false, tier: standingTier(standing) };
    });
    if (outcome.refused) return fail(outcome.refused.code, outcome.refused);

    // Read after the commit so the token and balance are as the transaction left them; a failure here cannot undo it.
    const { credits } = await prisma.player.findUnique({ where: { id: playerId }, select: { credits: true } });
    const factions = await factionsClaim(prisma, playerId);
    return {
      success: true,
      replayed: outcome.replayed,
      permit: permitView(outcome.permit),
      cost_credits: outcome.cost,
      credits,
      factions,
      token: await tokenFor(request, outcome.ship, factions)
    };
  });

  // Applies a mining violation notice the engine signed when the pilot's Patrol Alert filled, once per nonce: the
  // faction governing the system takes MINING_VIOLATION_REPUTATION off the pilot's standing, and the pilot's
  // transponder is flagged for a mandatory customs inspection at that faction's docks for an hour from issuance, signed
  // into the token's `factions.customs_flagged_*` so a reconnect cannot shed it. A late notice still settles once,
  // but cannot revive a citation whose signed hour has already elapsed; a replay changes nothing and answers with
  // the first result and the pilot's standings now.
  fastify.post('/factions/mining-violation', { schema: violationSchema, config: { docked: 'none' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const { notice } = request.body;
    const nowMs = Date.now();
    if (notice.pilotId !== playerId || !verifyMiningViolation(notice, fastify.claimKey.key)
        || notice.issuedAtMs > nowMs + MINING_VIOLATION_MAX_FUTURE_SKEW_MS) {
      return reply.code(STATUS.mining_violation_invalid).send(refusal({ code: 'mining_violation_invalid' }));
    }
    const outcome = await settleMiningViolation({ prisma, fastify, playerId, notice, nowMs });
    if (outcome.failure) return reply.code(outcome.failure.status).send(outcome.failure.body);

    const { credits } = await prisma.player.findUnique({ where: { id: playerId }, select: { credits: true } });
    const factions = await factionsClaim(prisma, playerId);
    return {
      success: true,
      replayed: outcome.replayed,
      faction_id: outcome.row.factionId,
      system_h3: outcome.row.systemH3,
      reputation_change: outcome.row.reputationChange,
      flagged_until_ms: outcome.row.flaggedUntil.getTime(),
      credits,
      standings: await standingsOf(prisma, playerId),
      factions,
      token: await tokenFor(request, outcome.ship, factions)
    };
  });
}
