import {
  COMPONENT_TYPES,
  ESSENTIAL_COMPONENTS,
  MIN_TIER,
  MAX_TIER,
  maxTierOf,
  maxComponentTierForHull,
  clampPassengers,
  repairQuote,
  computeShipAttributes,
  upgradeCost,
  hullBudget,
  totalSubsystemPoints
} from '../../config/components.js';
import { LIQUID_RESOURCE_TYPES, LIQUID_STORAGE_MIN_CARGO_TIER } from '../../config/cargo.js';
import {
  DEFAULT_QUALITY,
  QUALITY_GRADES,
  STANDING_BANDS,
  STANDING_DISCOUNT,
  STANDING_GATED_MIN_STANDING,
  STANDING_GATED_TIER,
  blackMarketMultiplier,
  normalizeQuality,
  qualityRank,
  quoteOutfit,
  standingBand
} from '../../config/outfitting.js';
import { devPassengersEnabled } from '../../config/dev.js';
import { currentLease } from '../../lib/cargo.js';
import { dockedGateRefusal } from '../../lib/docked-gate.js';
import { dockedReceiptRefusal, dockedReceiptSchema } from '../../lib/docked-receipt.js';
import { landerStockRefusal, stationServices, upgradeStockRefusal } from '../../lib/outfitting-station.js';
import { standingsOf } from '../../lib/reputation.js';
import { lockActiveShip, readActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import { quirkSum } from '../../config/pilot-quirks.js';
import { CREDIT_REASONS, changeCredits } from '../../lib/credits.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { SECURITY } from '../../schemas/shared.js';
import { devPassengersResponses, loadoutResponses, repairResponses, upgradeResponses } from '../../schemas/ship.js';

// `dockedReceipt` is optional here on purpose: the route answers its absence with the coded 403
// `docked_receipt_required` rather than a generic schema 400.
// The lowest hull tier that may fit a planetary lander.
const LANDER_MIN_HULL_TIER = 2;

const loadoutSchema = {
  tags: ['ship'],
  summary: 'The pilot\'s active ship',
  description: 'The components, their repair prices and the attributes they add up to. A pilot with no ship yet gets the default one.',
  security: SECURITY,
  response: loadoutResponses
};

const upgradeSchema = {
  tags: ['ship'],
  summary: 'Fit or upgrade a component',
  description: 'Docked only: the body carries the engine-signed docked receipt. Fits `componentType` at `targetTier` and `qualityGrade` (BASIC by default), charging the quoted price. A dock a faction governs raises a component to Tier 5 only for a pilot with standing 150 or better with that faction (403 hull_standing_too_low for the HULL, part_standing_too_low for any other).',
  security: SECURITY,
  response: upgradeResponses,
  body: {
    type: 'object',
    required: ['componentType', 'targetTier'],
    properties: {
      componentType: { type: 'string', enum: COMPONENT_TYPES },
      targetTier: { type: 'integer', minimum: 0, maximum: MAX_TIER },
      qualityGrade: { type: 'string', enum: QUALITY_GRADES },
      dockedReceipt: dockedReceiptSchema
    }
  }
};

// `componentTypes` limits the repair to those components (all damaged ones by default).
const repairSchema = {
  tags: ['ship'],
  summary: 'Repair damaged components',
  description: 'Docked only: the body carries the engine-signed docked receipt. Restores the damaged components (those named in `componentTypes`, or all) to 100% health for their repair prices.',
  security: SECURITY,
  response: repairResponses,
  body: {
    type: 'object',
    properties: {
      componentTypes: { type: 'array', items: { type: 'string', enum: COMPONENT_TYPES }, minItems: 1, uniqueItems: true },
      dockedReceipt: dockedReceiptSchema
    }
  }
};

// Development-only: sets the passenger count directly, as a testing aid outside missions.
const devPassengersSchema = {
  tags: ['ship'],
  summary: 'Set the passengers aboard (development only)',
  description: 'Development only: the route is not registered in production.',
  security: SECURITY,
  response: devPassengersResponses,
  body: {
    type: 'object',
    required: ['passengersAboard'],
    additionalProperties: false,
    properties: { passengersAboard: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }
  }
};

export default async function shipRoutes(fastify, opts) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  // In production the test-only passenger route is never registered.
  const devPassengers = opts.devPassengers ?? devPassengersEnabled();

  fastify.addHook('onRequest', fastify.authenticate);

  // Runs `fn(tx, ship)` inside one transaction holding the per-player lock (see lockActiveShip).
  function withActiveShip(request, fn) {
    return prisma.$transaction(async (tx) => fn(tx, await lockActiveShip(tx, request.user)));
  }

  const fail = (status, error, extra = {}) => ({ failure: { status, body: { error, ...extra } } });

  fastify.get('/loadout', { schema: loadoutSchema, config: { docked: 'none' } }, async (request) => {
    const ship = await readActiveShip(prisma, request.user);
    return toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
  });

  if (devPassengers) {
    fastify.post('/dev/passengers', { schema: devPassengersSchema, config: { docked: 'none' } }, async (request, reply) => {
      const { passengersAboard } = request.body;
      const outcome = await withActiveShip(request, async (tx, ship) => {
        const capacity = computeShipAttributes(ship.components, 0, ship.traits, ship.crew).passenger_capacity;
        // Active crew take berths too, so the passengers fit what they leave.
        if (passengersAboard + ship.crew.length > capacity) {
          return fail(400, `Passengers aboard and crew cannot exceed the passenger capacity of ${capacity}.`, {
            code: 'passengers_exceed_capacity',
            passenger_capacity: capacity
          });
        }
        await tx.spaceship.update({ where: { id: ship.id }, data: { passengersAboard } });
        return { shipId: ship.id, components: ship.components, passengersAboard, traits: ship.traits, crew: ship.crew, factions: ship.factions };
      });
      if (outcome.failure) return reply.code(outcome.failure.status).send(outcome.failure.body);
      const loadout = toLoadout(outcome.shipId, outcome.components, outcome.passengersAboard, outcome.traits, outcome.crew);
      return { ...loadout, token: await reissueToken(fastify, request, loadout.ship_attributes, outcome.factions) };
    });
  }

  fastify.post('/upgrade', { schema: upgradeSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const { componentType, targetTier, dockedReceipt } = request.body;
    const qualityGrade = request.body.qualityGrade ?? DEFAULT_QUALITY;
    const playerId = request.user.sub;

    // Upgrades are only offered while docked, and the engine alone knows that. These checks are
    // stateless and run before the transaction, so a refusal charges and changes nothing. They come
    // first, so an undocked guest is told to dock rather than that the hull is locked.
    if (!dockedReceipt) {
      return reply.code(403).send({
        error: 'Upgrades require a docked receipt from the engine.',
        code: 'docked_receipt_required'
      });
    }
    const refusal = await dockedReceiptRefusal(dockedReceipt, {
      pilotId: playerId,
      publicKey: fastify.claimKey.key,
      db: prisma,
      nowMs: Date.now(),
      log: request.log
    });
    if (refusal) return reply.code(403).send(refusal);
    // A station that locked the pilot out does no business with them, and the guild shipyard none until its berth is paid.
    const gated = await dockedGateRefusal(request, prisma, dockedReceipt);
    if (gated) return reply.code(gated[0]).send(gated[1]);

    if (ESSENTIAL_COMPONENTS.includes(componentType) && targetTier === 0) {
      return reply.code(400).send({
        error: `${componentType} is an essential component and cannot be unequipped (minimum tier is 1).`
      });
    }

    if (targetTier > maxTierOf(componentType)) {
      return reply.code(400).send({
        error: `${componentType} has no tier ${targetTier} (maximum tier is ${maxTierOf(componentType)}).`,
        code: 'tier_above_component_max',
        maxTier: maxTierOf(componentType)
      });
    }

    // A dock sells only what its signed catalog stocks: the component type, up to its tier, in a grade it carries.
    // Landers are outside the engine's catalog: a dock fits them only up to its own tier ceiling, only a
    // wealthy free port or the guild shipyard stocks Artisan ones, and the guild shipyard stocks no Cheap ones.
    const stocked = componentType === 'LANDER'
      ? landerStockRefusal(dockedReceipt, { targetTier, qualityGrade })
      : upgradeStockRefusal(dockedReceipt, { componentType, targetTier, qualityGrade });
    if (stocked) return reply.code(403).send(stocked);

    // Every check, the credit deduction and the tier change commit or roll back together.
    const outcome = await withActiveShip(request, async (tx, ship) => {
      // Guests cannot upgrade the hull until they link an account. Decided from the identity
      // record, never from the token or the request.
      if (componentType === 'HULL' || componentType === 'LANDER') {
        const player = await tx.player.findUnique({ where: { id: playerId }, select: { isAnonymous: true } });
        if (componentType === 'HULL' && player?.isAnonymous) {
          return fail(403, 'Hull upgrades are locked until you link an account.', { code: 'guest_hull_locked' });
        }
        // A lander is for registered pilots on a Tier 2+ hull: guests and Tier 1 hulls are refused.
        if (componentType === 'LANDER') {
          const hullTier = ship.components.find((c) => c.type === 'HULL')?.tier ?? MIN_TIER;
          if (player?.isAnonymous || hullTier < LANDER_MIN_HULL_TIER) {
            return fail(403, 'Planetary landers need a linked account and a Tier 2 or better hull.', {
              code: 'lander_restricted_guest_or_t1'
            });
          }
        }
      }

      // The faction governing the dock decides the pilot's price (standing) and whether they are served at all.
      const stationFactionId = dockedReceipt.controllingFactionId || '';
      let standing = 0;
      let band = null;
      let discount = 0;
      let hostileMult = 1;
      if (stationFactionId) {
        standing = (await standingsOf(tx, playerId))[stationFactionId] ?? 0;
        const colors = standing > 0
          ? (await tx.player.findUnique({ where: { id: playerId }, select: { activeColorsFactionId: true } }))?.activeColorsFactionId
          : null;
        band = standingBand(standing, { flyingColors: colors === stationFactionId });
        discount = STANDING_DISCOUNT[band];
        if (band === STANDING_BANDS.HOSTILE) {
          // Civilian terminals refuse a Hostile pilot; only a low-sec dock refits them, on the black market.
          if (!stationServices.isLowSecDock(dockedReceipt)) {
            return fail(403, 'This terminal refuses Hostile pilots.', { code: 'terminal_barred_hostile' });
          }
          hostileMult = blackMarketMultiplier(dockedReceipt.dockedEntityId);
        }
      }

      const currentHullTier = ship.components.find((c) => c.type === 'HULL')?.tier ?? MIN_TIER;
      const currentComponentTier = ship.components.find((c) => c.type === componentType)?.tier ?? (ESSENTIAL_COMPONENTS.includes(componentType) ? MIN_TIER : 0);
      const currentPoints = totalSubsystemPoints(ship.components);

      // No component is fitted more than HULL_TIER_COMPONENT_HEADROOM tiers above the hull. A ship already over it
      // keeps what it has, but buys nothing above the cap, a regrade at its own tier included.
      const hullCap = maxComponentTierForHull(currentHullTier);
      if (componentType !== 'HULL' && targetTier > hullCap) {
        return fail(400, `${componentType} cannot be fitted above tier ${hullCap} on a Tier ${currentHullTier} hull.`, {
          code: 'tier_above_hull_cap',
          maxTier: hullCap,
          hullTier: currentHullTier
        });
      }

      if (componentType === 'HULL') {
        const budget = hullBudget(targetTier, ship.traits);
        if (currentPoints > budget) {
          return fail(400, `Upgrade exceeds Hull Tier ${targetTier} budget of ${budget} points (requested: ${currentPoints}).`);
        }
      } else {
        const projectedPoints = currentPoints - currentComponentTier + targetTier;
        const budget = hullBudget(currentHullTier, ship.traits);
        if (projectedPoints > budget) {
          return fail(400, `Upgrade exceeds Hull Tier ${currentHullTier} budget of ${budget} points (requested: ${projectedPoints}).`);
        }
      }

      const row = ship.components.find((c) => c.type === componentType);
      const fromTier = row?.tier ?? (ESSENTIAL_COMPONENTS.includes(componentType) ? MIN_TIER : 0);
      // A hold with liquids in it keeps its tanks: CARGO is never refitted below them while any is aboard.
      if (componentType === 'CARGO' && fromTier >= LIQUID_STORAGE_MIN_CARGO_TIER && targetTier < LIQUID_STORAGE_MIN_CARGO_TIER) {
        const lots = (await currentLease(tx, playerId))?.lots ?? [];
        if (lots.some((lot) => LIQUID_RESOURCE_TYPES.includes(lot.resource_type) && lot.units_milli > 0)) {
          return fail(400, 'Cannot downgrade cargo hold below Tier 2 while liquid commodities (Water, LOX, LH2) are aboard. Jettison or sell liquids first.', {
            code: 'refusal_cargo_liquids_aboard'
          });
        }
      }
      if (targetTier < fromTier || (fromTier === 0 && targetTier === 0)) return fail(400, `${componentType} is already at tier ${fromTier}.`);
      // A fitted part can be replaced by a better grade (a regrade, at its own tier or on the way up) but never
      // by a worse one: there is no buy-back, so a cheaper grade would only be a discount on the tier. The one
      // exception is an essential component's starter part (its free tier-1 Basic part), which may become a
      // Cheap part as its tier rises.
      const fitted = fromTier > 0;
      const fromQuality = fitted ? normalizeQuality(row?.quality) : DEFAULT_QUALITY;
      const starter = ESSENTIAL_COMPONENTS.includes(componentType) && fromTier === MIN_TIER && fromQuality === DEFAULT_QUALITY;
      if (fitted && qualityRank(qualityGrade) < qualityRank(fromQuality) && !(starter && targetTier > fromTier)) {
        return fail(400, `${componentType} is ${fromQuality} grade and cannot be replaced by a lower grade (${qualityGrade}).`, {
          code: 'quality_downgrade_refused',
          currentQualityGrade: fromQuality
        });
      }
      if (targetTier === fromTier && qualityGrade === fromQuality) {
        return fail(400, `${componentType} is already at tier ${fromTier}${fitted ? ` (${fromQuality})` : ''}.`);
      }

      // A faction's dock asks for standing to raise a component to the gated tier, one bought straight at it included. A
      // component already there is not being bought again, so its regrade passes.
      if (stationFactionId && fromTier < STANDING_GATED_TIER && targetTier >= STANDING_GATED_TIER && standing < STANDING_GATED_MIN_STANDING) {
        const isHull = componentType === 'HULL';
        const named = isHull ? 'hull' : `${componentType} part`;
        return fail(403, `A Tier ${STANDING_GATED_TIER} ${named} needs a standing of ${STANDING_GATED_MIN_STANDING} with this station's faction (yours is ${standing}).`, {
          code: isHull ? 'hull_standing_too_low' : 'part_standing_too_low',
          factionId: stationFactionId,
          requiredStanding: STANDING_GATED_MIN_STANDING,
          standing,
          ...(!isHull && { componentType })
        });
      }

      // Guarded deduction: only succeeds while the balance still covers the cost.
      const cost = quoteOutfit({
        from: { tier: fromTier, quality: fromQuality },
        to: { tier: targetTier, quality: qualityGrade },
        tierCost: (from, to) => upgradeCost(from, to, componentType),
        starter,
        discount: discount + quirkSum(ship.traits, 'outfitDiscount'),
        hostileMult
      }).price;
      const paid = await changeCredits(tx, playerId, -cost, { reason: CREDIT_REASONS.OUTFIT, referenceId: componentType });
      if (paid === null) {
        const player = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
        if (!player) return fail(404, 'Player not found.');
        return fail(402, `Insufficient credits: upgrade costs ${cost}, balance is ${player.credits}.`, {
          cost,
          credits: player.credits
        });
      }

      if (row) {
        await tx.shipComponentRecord.update({ where: { id: row.id }, data: { tier: targetTier, quality: qualityGrade, healthPct: 100 } });
      } else {
        await tx.shipComponentRecord.create({ data: { spaceshipId: ship.id, type: componentType, tier: targetTier, quality: qualityGrade } });
      }

      // A component change can lower the passenger capacity; persist the clamped count with it.
      const components = await tx.shipComponentRecord.findMany({ where: { spaceshipId: ship.id } });
      const capacity = computeShipAttributes(components, 0, ship.traits, ship.crew).passenger_capacity;
      const passengersAboard = clampPassengers(ship.passengersAboard, capacity - ship.crew.length);
      if (passengersAboard !== ship.passengersAboard) {
        await tx.spaceship.update({ where: { id: ship.id }, data: { passengersAboard } });
      }

      const player = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
      return { shipId: ship.id, components, passengersAboard, traits: ship.traits, crew: ship.crew, factions: ship.factions, cost, credits: player.credits, qualityGrade, standingBand: band, blackMarket: hostileMult > 1 };
    });

    if (outcome.failure) return reply.code(outcome.failure.status).send(outcome.failure.body);
    const loadout = toLoadout(outcome.shipId, outcome.components, outcome.passengersAboard, outcome.traits, outcome.crew);
    return { ...loadout, cost: outcome.cost, credits: outcome.credits, qualityGrade: outcome.qualityGrade, standingBand: outcome.standingBand, blackMarket: outcome.blackMarket, token: await reissueToken(fastify, request, loadout.ship_attributes, outcome.factions) };
  });
  // Restores damaged components (customs captures and fights wear them, see config/customs.js) to 100% for
  // repairCreditsPerPct credits per missing point, which rises with the component's tier, while docked. Each part costs
  // its repairQuote, the same `repairCost` every loadout quotes for it.
  fastify.post('/repair', { schema: repairSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const { componentTypes, dockedReceipt } = request.body;
    const playerId = request.user.sub;

    if (!dockedReceipt) {
      return reply.code(403).send({ error: 'Repairs require a docked receipt from the engine.', code: 'docked_receipt_required' });
    }
    const refusal = await dockedReceiptRefusal(dockedReceipt, {
      pilotId: playerId,
      publicKey: fastify.claimKey.key,
      db: prisma,
      nowMs: Date.now(),
      log: request.log
    });
    if (refusal) return reply.code(403).send(refusal);
    const gated = await dockedGateRefusal(request, prisma, dockedReceipt);
    if (gated) return reply.code(gated[0]).send(gated[1]);

    const outcome = await withActiveShip(request, async (tx, ship) => {
      const damaged = ship.components.filter((c) => c.tier > 0 && c.healthPct < 100 && (!componentTypes || componentTypes.includes(c.type)));
      if (damaged.length === 0) return fail(409, 'Nothing needs repair.', { code: 'nothing_to_repair' });
      const repaired = damaged.map((c) => ({ type: c.type, healthBefore: c.healthPct, cost: repairQuote(c.type, c.tier, c.healthPct, ship.traits).repairCost }));
      const cost = repaired.reduce((sum, r) => sum + r.cost, 0);

      const paid = await changeCredits(tx, playerId, -cost, { reason: CREDIT_REASONS.REPAIR, referenceId: ship.id });
      if (paid === null) {
        const player = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
        if (!player) return fail(404, 'Player not found.');
        return fail(402, `Insufficient credits: repairs cost ${cost}, balance is ${player.credits}.`, { cost, credits: player.credits });
      }
      await tx.shipComponentRecord.updateMany({ where: { id: { in: damaged.map((c) => c.id) } }, data: { healthPct: 100 } });

      const components = await tx.shipComponentRecord.findMany({ where: { spaceshipId: ship.id } });
      const player = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
      return { shipId: ship.id, components, passengersAboard: ship.passengersAboard, traits: ship.traits, crew: ship.crew, factions: ship.factions, cost, credits: player.credits, repaired };
    });

    if (outcome.failure) return reply.code(outcome.failure.status).send(outcome.failure.body);
    const loadout = toLoadout(outcome.shipId, outcome.components, outcome.passengersAboard, outcome.traits, outcome.crew);
    return {
      ...loadout,
      cost: outcome.cost,
      credits: outcome.credits,
      repaired: outcome.repaired,
      token: await reissueToken(fastify, request, loadout.ship_attributes, outcome.factions)
    };
  });
}
