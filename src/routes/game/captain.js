import { TRAIT_IDS, traitUnlockRefusal } from '../../config/captain.js';
import { SHORE_LEAVE_COOLDOWN_MS } from '../../config/crew.js';
import { dockedGateRefusal } from '../../lib/docked-gate.js';
import { DOCKED_ENTITY_ID_PATTERN, dockedReceiptRefusal, dockedReceiptSchema } from '../../lib/docked-receipt.js';
import { captainTraits, captainView } from '../../lib/captain.js';
import { crewMemberView } from '../../lib/crew.js';
import { recordCrewDock } from '../../lib/crew-docking.js';
import { innStayCredits, nextStayAtMs, restCrew } from '../../lib/inn.js';
import { lockActiveShip, readActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import { quirkCredits } from '../../config/pilot-quirks.js';
import { CREDIT_REASONS, changeCredits } from '../../lib/credits.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { SECURITY } from '../../schemas/shared.js';
import { captainResponses, restResponses, traitResponses } from '../../schemas/captain.js';

// `dockedReceipt` is optional here on purpose: the route answers its absence with the coded 403
// `docked_receipt_required` rather than a generic schema 400. `stationId`, when sent, is the dock
// the client believes the ship is at; a receipt from any other dock is refused.
const traitSchema = {
  tags: ['captain'],
  summary: 'Unlock a captain trait',
  description: "Docked only: the body carries the engine-signed docked receipt (and optionally the stationId the client believes the ship is at). Spends one trait point on `traitId`, if the captain has a point and enough points in the trait's branch, and answers with a token re-signed with the new ship attributes. Refused 403 without a current receipt for this pilot (and stationId), 409 when the trait is already unlocked or no point is available, 400 prerequisite_not_met when the branch lacks points. The refusals carry the code in `error`.",
  security: SECURITY,
  response: traitResponses,
  body: {
    type: 'object',
    required: ['traitId'],
    additionalProperties: false,
    properties: {
      traitId: { type: 'string', enum: TRAIT_IDS },
      stationId: { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN },
      dockedReceipt: dockedReceiptSchema
    }
  }
};

const restSchema = {
  tags: ['captain'],
  summary: "Stay the night at the dock's inn",
  description: "Docked only: the body carries the engine-signed docked receipt (and optionally the stationId the client believes the ship is at). The captain pays for the night (at a station 5 to 15 credits by the dock's wealth; at a moon or planet outpost half that rounded up, 3 to 8) and the crew aboard take shore leave, up to the rested morale cap, on top of the free leave the docking gave; crew held by customs gain from neither. A stay gives the leave terms of the dock's signed class: station leave (the station morale gain, and the counted flight starts over), or at an outpost the outpost gain and half the counted flight stays counted, unless an Adept or better Chef aboard makes it station leave (the price stays the outpost one). The receipt's docking is recorded first. Refused 409 rest_cooldown until the inn's cooldown since the last paid stay at this dock has passed, 402 insufficient_credits, and 403 without a current receipt for this pilot (and stationId). Refusals charge and change nothing and carry the code in `error`.",
  security: SECURITY,
  response: restResponses,
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      stationId: { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN },
      dockedReceipt: dockedReceiptSchema
    }
  }
};

class StayRefused extends Error {
  constructor(refused) {
    super(refused.code);
    this.refused = refused;
  }
}

const MESSAGES = {
  docked_receipt_required: 'This needs a current docked receipt from the engine.',
  docked_receipt_invalid: 'The docked receipt is not valid for this pilot.',
  docked_receipt_wrong_station: 'The docked receipt is for a different station.',
  trait_already_unlocked: 'This trait is already unlocked.',
  prerequisite_not_met: 'Not enough points are spent in this branch to unlock this trait.',
  no_trait_points: 'No trait points are available.',
  rest_cooldown: 'The crew stayed the night at this dock too recently to stay again; next_rest_at_ms is when they can.',
  insufficient_credits: 'Not enough credits for the stay; cost_credits is its price.'
};
const STATUS = { trait_already_unlocked: 409, prerequisite_not_met: 400, no_trait_points: 409, rest_cooldown: 409, insufficient_credits: 402 };

// `{ error: <code>, message, ...details }`, the shape the captain routes answer refusals with.
const refusal = ({ code, ...details }) => ({ error: code, message: MESSAGES[code], ...details });

const captainSchema = {
  tags: ['captain'],
  summary: "The pilot's captain",
  description: "The captain's level, XP, unlocked traits and trait points. A pilot with no captain yet gets a Level 1 starter.",
  security: SECURITY,
  response: captainResponses
};

export default async function captainRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  // The refusal of a request whose docked receipt does not prove the pilot is docked now at the `stationId` it may name,
  // as `[status, body]`, or null, then the docked gate (a station lockout, an unpaid guild shipyard berth). Stateless
  // apart from the gate's reads, so a refusal changes nothing. An expired receipt is answered like a missing one: either
  // way the client must fetch a fresh one.
  async function dockedRefusal(request) {
    const { stationId, dockedReceipt } = request.body;
    if (!dockedReceipt) return [403, refusal({ code: 'docked_receipt_required' })];
    const receiptRefusal = await dockedReceiptRefusal(dockedReceipt, {
      pilotId: request.user.sub,
      publicKey: fastify.claimKey.key,
      db: prisma,
      nowMs: Date.now(),
      log: request.log
    });
    if (receiptRefusal) {
      const code = receiptRefusal.code === 'docked_receipt_expired' ? 'docked_receipt_required' : receiptRefusal.code;
      return [403, refusal({ code })];
    }
    if (stationId !== undefined && stationId !== dockedReceipt.dockedEntityId) {
      return [403, refusal({ code: 'docked_receipt_wrong_station' })];
    }
    return dockedGateRefusal(request, prisma, dockedReceipt);
  }

  fastify.get('/captain', { schema: captainSchema, config: { docked: 'none' } }, async (request) => {
    const ship = await readActiveShip(prisma, request.user);
    return { captain: captainView(ship.captain) };
  });

  // Spends one trait point and answers with a token re-signed with the new ship attributes, which the
  // engine adopts while docked. Trait points are only spent in port, and the engine alone knows that.
  fastify.post('/captain/trait', { schema: traitSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const { traitId } = request.body;

    // Checks that change nothing first.
    const notDocked = await dockedRefusal(request);
    if (notDocked) return reply.code(notDocked[0]).send(notDocked[1]);

    // The pilot's lock serialises every unlock, so one point is never spent twice.
    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const { captain } = ship;
      const refused = traitUnlockRefusal(traitId, { level: captainView(captain).level, traitIds: captainTraits(captain) });
      if (refused) return { refused };
      const unlockedTraits = [...captainTraits(captain), traitId];
      const updated = await tx.captain.update({ where: { id: captain.id }, data: { unlockedTraits } });
      return { ship, captain: updated, traits: [...ship.traits, traitId] };
    });
    if (outcome.refused) return reply.code(STATUS[outcome.refused.code]).send(refusal(outcome.refused));

    const { ship } = outcome;
    const loadout = toLoadout(ship.id, ship.components, ship.passengersAboard, outcome.traits, ship.crew);
    return {
      captain: captainView(outcome.captain),
      ship_attributes: loadout.ship_attributes,
      token: await reissueToken(fastify, request, loadout.ship_attributes, ship.factions)
    };
  });

  // An inn stay (docked-stations design Captain Decision #7): while docked, the captain pays innStayCredits (by the
  // dock's Wealth and class) and the crew aboard take shore leave on the dock class's terms, recovering the morale a
  // docking's leave gives up to the rested cap, on top of the free leave the docking gave (crew customs hold get
  // neither). Only paid stays start the inn's INN_STAY_COOLDOWN_MS at this dock: a stay is refused, uncharged, until
  // that long after the last paid stay there, while the docking's own leave (which the receipt's dock records first)
  // never holds one back. Every dock sells one; rooms gate nothing here. Trait points stay free to spend while docked,
  // stay or no.
  fastify.post('/captain/rest', { schema: restSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const notDocked = await dockedRefusal(request);
    if (notDocked) return reply.code(notDocked[0]).send(notDocked[1]);
    const { dockedReceipt } = request.body;
    const playerId = request.user.sub;

    const outcome = await prisma.$transaction(async (tx) => {
      const nowMs = Date.now();
      const locked = await lockActiveShip(tx, request.user);
      const costCredits = quirkCredits(innStayCredits(dockedReceipt), locked.traits, 'innCostMult');
      const { credits: heldCredits } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
      const { ship, docking } = await recordCrewDock(tx, locked, dockedReceipt);
      const nextRestAtMs = await nextStayAtMs(tx, ship, dockedReceipt);
      if (nextRestAtMs > nowMs) throw new StayRefused({ code: 'rest_cooldown', next_rest_at_ms: nextRestAtMs, retry_after_ms: nextRestAtMs - nowMs });
      const paid = await changeCredits(tx, playerId, -costCredits, { reason: CREDIT_REASONS.INN_STAY, referenceId: dockedReceipt.dockedEntityId });
      if (paid === null) throw new StayRefused({ code: 'insufficient_credits', cost_credits: costCredits, credits: heldCredits });
      const rested = await restCrew(tx, ship, dockedReceipt, nowMs);
      const { credits } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
      // The stay is now this dock's last leave, which the docking recorded before it could not say.
      return { ...rested, docking: { ...docking, nextLeaveAtMs: nowMs + SHORE_LEAVE_COOLDOWN_MS }, credits, nowMs, costCredits };
    }).catch((error) => {
      if (error instanceof StayRefused) return { refused: error.refused };
      throw error;
    });
    if (outcome.refused) return reply.code(STATUS[outcome.refused.code]).send(refusal(outcome.refused));

    const { ship } = outcome;
    const loadout = toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
    return {
      cost_credits: outcome.costCredits,
      credits: outcome.credits,
      rested_at_ms: outcome.nowMs,
      next_rest_at_ms: outcome.nextStayAtMs,
      crew_morale: outcome.moraleGains,
      crew: ship.crew.map((member) => crewMemberView(member, ship.traits)),
      docking: outcome.docking,
      ship_attributes: loadout.ship_attributes,
      token: await reissueToken(fastify, request, loadout.ship_attributes, ship.factions)
    };
  });
}
