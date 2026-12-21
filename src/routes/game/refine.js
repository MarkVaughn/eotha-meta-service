import { CARGO_MAX_LOTS, LIQUID_RESOURCE_TYPES, LIQUID_STORAGE_MIN_CARGO_TIER, isMinedResource } from '../../config/cargo.js';
import { CARGO_LOT_RESOURCE_TYPE_MAX_LENGTH, currentLease, usedM3 } from '../../lib/cargo.js';
import { dockedCargoRefusal, releaseHold } from '../../lib/docked-cargo.js';
import { DOCKED_ENTITY_ID_PATTERN, dockedReceiptSchema } from '../../lib/docked-receipt.js';
import { mergeLots, planRefine } from '../../lib/refine.js';
import { lockActiveShip, toLoadout } from '../../lib/ship.js';
import { CREDIT_REASONS, changeCredits, nonceRef } from '../../lib/credits.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { jobsResponses, dropOffResponses, collectResponses } from '../../schemas/refine.js';
import { SECURITY } from '../../schemas/shared.js';

// `dockedReceipt` is optional in the schemas so that the routes answer its absence with the coded 403.
const dropOffSchema = {
  tags: ['refine'],
  summary: 'Drop ore off to refine',
  description: 'Takes the named resources out of the hold into a refine job at the docked station and charges its fee.',
  security: SECURITY,
  response: dropOffResponses,
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['resourceTypes'],
    properties: {
      resourceTypes: {
        type: 'array', minItems: 1, maxItems: CARGO_MAX_LOTS, uniqueItems: true,
        items: { type: 'string', minLength: 1, maxLength: CARGO_LOT_RESOURCE_TYPE_MAX_LENGTH }
      },
      dockedReceipt: dockedReceiptSchema
    }
  }
};

const collectSchema = {
  tags: ['refine'],
  summary: 'Collect a refine job',
  description: 'Moves a finished job\'s output into the hold, whole, at the station it was dropped off at.',
  security: SECURITY,
  response: collectResponses,
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['jobId'],
    properties: { jobId: { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN }, dockedReceipt: dockedReceiptSchema }
  }
};

const jobView = (job) => ({
  job_id: job.id,
  station_id: job.stationId,
  system_h3: job.systemH3,
  yield_bp: job.yieldBp,
  input_lots: job.inputLots,
  output_lots: job.outputLots,
  fee_credits: job.feeCredits,
  created_at_ms: job.createdAt.getTime(),
  ready_at_ms: job.readyAt.getTime()
});

const refuse = (status, error, code, extra = {}) => ({ refusal: [status, { error, code, ...extra }] });

const jobsSchema = {
  tags: ['refine'],
  summary: 'Refine jobs',
  description: 'The pilot\'s refine jobs not yet collected, at every station.',
  security: SECURITY,
  response: jobsResponses
};

// Refining: a pilot drops mined ore off at a station's refiner and collects the metal there later. Both ends are docked
// services, and both change the stored hold, so each issues a new cargo lease and a token carrying it, as POST
// /game/cargo/clear-export does: the engine session of the old lease is fenced out and the client reconnects with the
// token. A client relays its last manifest first, or what it mined since is lost with the old lease.
export default async function refineRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  const dockRefusal = (request, nowMs) =>
    dockedCargoRefusal(fastify, request, { missing: 'Using a refiner requires a current docked receipt from the engine.', nowMs });

  // The pilot's jobs not yet collected, at every station.
  fastify.get('/cargo/refine', { schema: jobsSchema, config: { docked: 'none' } }, async (request) => {
    const jobs = await prisma.refineJob.findMany({
      where: { playerId: request.user.sub, collectedAt: null }, orderBy: [{ readyAt: 'asc' }, { id: 'asc' }]
    });
    return { jobs: jobs.map(jobView) };
  });

  // Drops off every lot of `resourceTypes` in the hold that refining improves, charging the fee now. The yield is the
  // one the engine signed for this dock's refiner.
  fastify.post('/cargo/refine', { schema: dropOffSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const { dockedReceipt, resourceTypes } = request.body;
    const nowMs = Date.now();
    const refused = await dockRefusal(request, nowMs);
    if (refused) return reply.code(refused[0]).send(refused[1]);
    const { refinerYieldBp: yieldBp } = dockedReceipt;
    if (yieldBp === undefined) {
      return reply.code(409).send({ error: 'This dock has no refiner.', code: 'no_refiner' });
    }
    if (!resourceTypes.every(isMinedResource)) {
      return reply.code(409).send({ error: 'Only mined resources can be refined.', code: 'not_refinable' });
    }

    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const previous = await currentLease(tx, playerId);
      const plan = planRefine(previous?.lots ?? [], resourceTypes, yieldBp);
      if (plan.inputs.length === 0) return refuse(409, 'The hold has nothing of that kind a refiner can improve.', 'nothing_to_refine');
      const paid = await changeCredits(tx, playerId, -plan.feeCredits, {
        reason: CREDIT_REASONS.REFINE_FEE, referenceId: nonceRef(dockedReceipt.nonce)
      });
      const { credits } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
      if (paid === null) {
        return refuse(402, 'Not enough credits for the refining fee.', 'refine_fee_unaffordable', { fee_credits: plan.feeCredits, credits });
      }
      const job = await tx.refineJob.create({
        data: {
          playerId,
          stationId: dockedReceipt.dockedEntityId,
          systemH3: dockedReceipt.systemH3,
          yieldBp,
          inputLots: plan.inputs,
          outputLots: plan.outputs,
          feeCredits: plan.feeCredits,
          createdAt: new Date(nowMs),
          readyAt: new Date(nowMs + plan.durationMs)
        }
      });
      return { job: jobView(job), credits, ...await releaseHold(fastify, tx, request, ship, previous, plan.remaining) };
    });
    if (outcome.refusal) return reply.code(outcome.refusal[0]).send(outcome.refusal[1]);
    return outcome;
  });

  // Moves a finished job's output into the hold, whole, at the station it was dropped off at.
  fastify.post('/cargo/refine/collect', { schema: collectSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const { dockedReceipt, jobId } = request.body;
    const nowMs = Date.now();
    const refused = await dockRefusal(request, nowMs);
    if (refused) return reply.code(refused[0]).send(refused[1]);

    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      // The pilot lock serialises this lookup with every other collection of the pilot's.
      const job = await tx.refineJob.findFirst({ where: { id: jobId, playerId } });
      if (!job) return refuse(404, 'No such refine job.', 'refine_job_not_found');
      if (job.collectedAt) return refuse(409, 'This refine job was already collected.', 'refine_job_collected');
      if (job.stationId !== dockedReceipt.dockedEntityId) {
        return refuse(409, 'Collect this refine job at the station it was dropped off at.', 'refine_wrong_station', { station_id: job.stationId });
      }
      if (job.readyAt.getTime() > nowMs) {
        return refuse(409, 'This refine job is not ready yet.', 'refine_not_ready', {
          ready_at_ms: job.readyAt.getTime(), remaining_ms: job.readyAt.getTime() - nowMs
        });
      }
      const previous = await currentLease(tx, playerId);
      const lots = mergeLots(previous?.lots ?? [], job.outputLots);
      const { ship_attributes: attributes } = toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
      if (attributes.cargo_tier < LIQUID_STORAGE_MIN_CARGO_TIER
        && job.outputLots.some((lot) => LIQUID_RESOURCE_TYPES.includes(lot.resource_type))) {
        return refuse(409, 'Collecting liquids needs a Tier 2 cargo hold.', 'liquid_storage_required');
      }
      if (lots.length > CARGO_MAX_LOTS || usedM3(lots) > attributes.cargo_capacity_m3) {
        return refuse(409, 'The hold has no room for the refined cargo.', 'cargo_hold_full');
      }
      await tx.refineJob.update({ where: { id: job.id }, data: { collectedAt: new Date(nowMs) } });
      return { job: jobView(job), ...await releaseHold(fastify, tx, request, ship, previous, lots) };
    });
    if (outcome.refusal) return reply.code(outcome.refusal[0]).send(outcome.refusal[1]);
    return outcome;
  });
}
