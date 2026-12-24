import { createHash } from 'node:crypto';
import { PlanetarySurvey } from '../../lib/contracts/exploration.js';
import { H3_PATTERN } from '../../config/patterns.js';
import { PLANET_CHART_XP, SYSTEM_CHART_XP } from '../../config/captain.js';
import { awardCaptainXp } from '../../lib/captain.js';
import {
  verifyPlanetChartKey,
  verifySystemChartSignature
} from '../../lib/chart-claim.js';
import { SETTLEMENT } from '../../config/crew-morale.js';
import { deductCrewRevenueShare, payrollCrewOf, recordCrewSettlement } from '../../lib/crew.js';
import { lockActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import { stationLockoutRefusal } from '../../lib/customs.js';
import { DOCKED_ENTITY_ID_PATTERN, dockedReceiptRefusal, dockedReceiptSchema } from '../../lib/docked-receipt.js';
import { recordCrewDock } from '../../lib/crew-docking.js';
import { quirkCredits } from '../../config/pilot-quirks.js';
import { CREDIT_REASONS, changeCredits } from '../../lib/credits.js';
import { addSharedSchemas } from '../../schemas/index.js';
import {
  registerPlanetResponses, claimSystemResponses, inventoryResponses, queryResponses, sellResponses
} from '../../schemas/charts.js';
import { SECURITY } from '../../schemas/shared.js';

const PLANET_CHART_PAYOUT = 500;
// A system chart pays a base plus a share for each planet the engine counted and signed into it.
const SYSTEM_CHART_BASE_PAYOUT = 900;
const SYSTEM_CHART_PAYOUT_PER_PLANET = 400;

const uint = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const id = { type: 'string', minLength: 1, maxLength: 256 };
const signature = { type: 'string', minLength: 1, maxLength: 512 };
// Standard base64 of exactly 32 bytes.
const digest32 = { type: 'string', pattern: '^[A-Za-z0-9+/]{43}=$' };

const registerPlanetSchema = {
  tags: ['charts'],
  summary: 'Register a planet chart',
  description: 'Records a planet survey the engine signed. A newer key for an unsold chart replaces it; only a new chart earns captain XP.',
  security: SECURITY,
  response: registerPlanetResponses,
  body: {
    type: 'object',
    required: ['chartKey', 'surveyBytesBase64'],
    properties: {
      chartKey: {
        type: 'object',
        required: ['planetId', 'pilotId', 'systemH3', 'completedAtMs', 'signature'],
        properties: {
          planetId: id,
          pilotId: id,
          systemH3: { type: 'string', pattern: H3_PATTERN },
          completedAtMs: uint,
          signature
        }
      },
      // Exact PlanetarySurvey protobuf bytes the RTSE signed; the survey JSON is derived from these.
      surveyBytesBase64: { type: 'string', minLength: 1, maxLength: 1_000_000 }
    }
  }
};

const claimSystemSchema = {
  tags: ['charts'],
  summary: 'Claim a system chart',
  description: 'Records a fully charted system the engine signed, once per pilot and system.',
  security: SECURITY,
  response: claimSystemResponses,
  body: {
    type: 'object',
    required: ['systemKey'],
    properties: {
      systemKey: {
        type: 'object',
        // systemDigest is required: V1 keys, signed without it, are refused.
        required: ['systemH3', 'pilotId', 'totalBodiesCharted', 'chartedAtMs', 'signature', 'systemDigest'],
        properties: {
          systemH3: { type: 'string', pattern: H3_PATTERN },
          pilotId: id,
          totalBodiesCharted: { type: 'integer', minimum: 0, maximum: 4294967295 },
          chartedAtMs: uint,
          signature,
          // Base64 of the 32-byte SHA-256 over the system's planet survey hashes the RTSE signed.
          systemDigest: digest32
        }
      }
    }
  }
};

const querySchema = {
  tags: ['charts'],
  summary: 'One chart, or a system\'s charts',
  description: 'With `planetId`, that planet chart and its survey; with `systemH3`, the system chart and the planets charted there. Exactly one of the two.',
  security: SECURITY,
  response: queryResponses,
  querystring: {
    type: 'object',
    properties: {
      planetId: id,
      systemH3: { type: 'string', pattern: H3_PATTERN }
    }
  }
};

const sellSchema = {
  tags: ['charts'],
  summary: 'Sell a chart',
  description: 'Sells a planet or system chart while docked, once. The crew aboard take their share of the reward first.',
  security: SECURITY,
  response: sellResponses,
  body: {
    type: 'object',
    properties: {
      planetId: id,
      systemH3: { type: 'string', pattern: H3_PATTERN },
      // Take the whole reward and owe the crew their cut (see POST /game/crew/pay-arrears).
      deferCrewPay: { type: 'boolean', default: false },
      // Optional in the schema so that the route answers its absence with the coded 403.
      dockedReceipt: dockedReceiptSchema,
      // Charts sell at any station, the one the receipt names; a `stationId` sent as well must be that one.
      stationId: { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN }
    }
  }
};

const iso = (d) => (d ? d.toISOString() : null);

function planetView(c, withSurvey = false) {
  return {
    planetId: c.planetId,
    systemH3: c.systemH3,
    completedAtMs: Number(c.completedAtMs),
    signature: c.signature,
    sold: !!c.soldAt,
    soldAt: iso(c.soldAt),
    discoveredAt: iso(c.discoveredAt),
    ...(withSurvey ? { survey: c.surveyJson } : {})
  };
}

function systemView(c) {
  return {
    systemH3: c.systemH3,
    totalBodiesCharted: c.totalBodiesCharted,
    chartedAtMs: Number(c.chartedAtMs),
    signature: c.signature,
    systemDigest: c.systemDigest ? Buffer.from(c.systemDigest).toString('base64') : null,
    sold: !!c.soldAt,
    soldAt: iso(c.soldAt),
    discoveredAt: iso(c.discoveredAt)
  };
}

const inventorySchema = {
  tags: ['charts'],
  summary: 'The pilot\'s charts',
  description: 'Every planet and system chart the pilot holds, without the surveys.',
  security: SECURITY,
  response: inventoryResponses
};

export default async function chartsRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  const staleKey = (reply) => reply.code(409).send({
    error: 'STALE_CHART_KEY',
    message: 'Existing chart has newer or identical timestamp'
  });
  const alreadySold = (reply) => reply.code(409).send({
    error: 'CHART_ALREADY_SOLD',
    message: 'Sold charts cannot be overwritten'
  });

  // Records a newly verified chart with `create(tx)` and awards its captain XP in one transaction
  // holding the pilot's lock, so the XP is earned exactly once per chart: a duplicate fails the create
  // (P2002) and rolls the award back with it.
  const recordWithXp = (request, xp, create) => prisma.$transaction(async (tx) => {
    const { captain, traits } = await lockActiveShip(tx, request.user);
    await create(tx);
    return awardCaptainXp(tx, captain, quirkCredits(xp, traits, 'researchXpMult'), { traits });
  });

  // Registering a chart and claiming a system are not docked services: they take no docked receipt, and the client
  // posts them wherever a chart is sealed, so there is no docking to gate.
  fastify.post('/charts/register-planet', { schema: registerPlanetSchema, config: { docked: 'none' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const { chartKey, surveyBytesBase64 } = request.body;
    const playerId = request.user.sub;
    if (chartKey.pilotId !== playerId) {
      return reply.code(403).send({ error: 'Chart does not belong to the authenticated pilot.' });
    }

    // The signature binds the exact survey bytes; the survey JSON is only ever derived from them.
    const surveyBytes = Buffer.from(surveyBytesBase64, 'base64');
    const surveyHash = createHash('sha256').update(surveyBytes).digest();
    if (!verifyPlanetChartKey(chartKey, chartKey.signature, surveyHash, fastify.claimKey.key)) {
      return reply.code(403).send({ error: 'Invalid chart signature.' });
    }
    let surveyJson;
    try {
      surveyJson = PlanetarySurvey.toJSON(PlanetarySurvey.decode(surveyBytes));
    } catch {
      return reply.code(400).send({ error: 'surveyBytesBase64 is not a valid PlanetarySurvey.' });
    }

    const completedAtMs = BigInt(chartKey.completedAtMs);
    const data = { systemH3: chartKey.systemH3, completedAtMs, signature: chartKey.signature, surveyJson };
    const reject = (existing, reply) => {
      if (completedAtMs <= BigInt(existing.completedAtMs)) return staleKey(reply);
      return alreadySold(reply); // newer key, but the existing chart was already sold
    };

    const where = { playerId_planetId: { playerId, planetId: chartKey.planetId } };
    const existing = await prisma.planetChart.findUnique({ where });
    if (!existing) {
      try {
        const captain = await recordWithXp(request, PLANET_CHART_XP, (tx) =>
          tx.planetChart.create({ data: { playerId, planetId: chartKey.planetId, ...data } }));
        return { registered: true, planetId: chartKey.planetId, ...captain };
      } catch (err) {
        if (err?.code !== 'P2002') throw err;
        // Lost a creation race: fall through to the update path.
      }
    }
    // Guarded update so concurrent submissions can neither roll back a newer key nor touch a sold chart.
    // A newer key for a chart already registered awards no XP.
    const { count } = await prisma.planetChart.updateMany({
      where: { playerId, planetId: chartKey.planetId, soldAt: null, completedAtMs: { lt: completedAtMs } },
      data
    });
    if (count !== 1) {
      const current = await prisma.planetChart.findUnique({ where });
      return reject(current ?? existing ?? { completedAtMs }, reply);
    }
    return { registered: true, planetId: chartKey.planetId };
  });

  fastify.post('/charts/claim-system', { schema: claimSystemSchema, config: { docked: 'none' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const { systemKey } = request.body;
    const playerId = request.user.sub;
    if (systemKey.pilotId !== playerId) {
      return reply.code(403).send({ error: 'Chart does not belong to the authenticated pilot.' });
    }
    // totalBodiesCharted is not validated against any local body count: the meta-service has no
    // system catalog. It is authoritative because the RTSE's Ed25519 signature covers it in the
    // canonical EOTHA_SYSTEM_CHART_V2 payload (pilot, systemH3, totalBodiesCharted, chartedAtMs,
    // systemDigest), so a client cannot alter the count or the digest without invalidating the
    // signature.
    const systemDigest = Buffer.from(systemKey.systemDigest, 'base64');
    if (!verifySystemChartSignature(systemKey, systemDigest, fastify.claimKey.key)) {
      return reply.code(403).send({ error: 'Invalid chart signature.' });
    }

    const data = {
      totalBodiesCharted: systemKey.totalBodiesCharted,
      chartedAtMs: BigInt(systemKey.chartedAtMs),
      signature: systemKey.signature,
      systemDigest
    };
    const duplicate = () => reply.code(409).send({ error: 'SYSTEM_ALREADY_CLAIMED' });
    try {
      const captain = await recordWithXp(request, SYSTEM_CHART_XP, (tx) =>
        tx.systemChart.create({ data: { playerId, systemH3: systemKey.systemH3, ...data } }));
      return { claimed: true, systemH3: systemKey.systemH3, ...captain };
    } catch (err) {
      if (err?.code === 'P2002') return duplicate();
      throw err;
    }
  });

  fastify.get('/charts/inventory', { schema: inventorySchema, config: { docked: 'none' } }, async (request) => {
    const playerId = request.user.sub;
    const [planets, systems] = await Promise.all([
      prisma.planetChart.findMany({ where: { playerId }, orderBy: { discoveredAt: 'asc' } }),
      prisma.systemChart.findMany({ where: { playerId }, orderBy: { discoveredAt: 'asc' } })
    ]);
    return { planetCharts: planets.map((c) => planetView(c)), systemCharts: systems.map(systemView) };
  });

  fastify.get('/charts/query', { schema: querySchema, config: { docked: 'none' } }, async (request, reply) => {
    const { planetId, systemH3 } = request.query;
    const playerId = request.user.sub;
    if ((planetId === undefined) === (systemH3 === undefined)) {
      return reply.code(400).send({ error: 'Provide exactly one of planetId or systemH3.' });
    }

    if (planetId !== undefined) {
      const chart = await prisma.planetChart.findUnique({ where: { playerId_planetId: { playerId, planetId } } });
      if (!chart) return reply.code(404).send({ error: 'Chart not registered.' });
      return planetView(chart, true);
    }

    const [system, planets] = await Promise.all([
      prisma.systemChart.findUnique({ where: { playerId_systemH3: { playerId, systemH3 } } }),
      prisma.planetChart.findMany({ where: { playerId, systemH3 } })
    ]);
    if (!system && planets.length === 0) return reply.code(404).send({ error: 'Chart not registered.' });
    return {
      systemH3,
      systemChart: system ? systemView(system) : null,
      planetCharts: planets.map((c) => planetView(c, true))
    };
  });

  // A chart is sold only in port: the engine-signed docked receipt proves it and names the station. Exempt from the
  // docked gate, as selling cargo is; a station lockout still refuses the sale.
  fastify.post('/charts/sell', { schema: sellSchema, config: { docked: 'exempt' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const { planetId, systemH3, deferCrewPay, dockedReceipt, stationId } = request.body;
    const playerId = request.user.sub;
    if (!dockedReceipt) {
      return reply.code(403).send({ error: 'Selling a chart requires a current docked receipt from the engine.', code: 'docked_receipt_required' });
    }
    const nowMs = Date.now();
    const refused = await dockedReceiptRefusal(dockedReceipt, { pilotId: playerId, publicKey: fastify.claimKey.key, db: prisma, nowMs, log: request.log });
    if (refused) return reply.code(403).send(refused);
    if (stationId !== undefined && stationId !== dockedReceipt.dockedEntityId) {
      return reply.code(403).send({ error: 'The docked receipt is for a different station.', code: 'docked_receipt_wrong_station' });
    }
    const lockout = await stationLockoutRefusal(prisma, playerId, dockedReceipt.dockedEntityId, nowMs);
    if (lockout) return reply.code(403).send(lockout);
    if ((planetId === undefined) === (systemH3 === undefined)) {
      return reply.code(400).send({ error: 'Provide exactly one of planetId or systemH3.' });
    }
    const isPlanet = planetId !== undefined;

    const model = isPlanet ? prisma.planetChart : prisma.systemChart;
    const where = isPlanet ? { playerId, planetId } : { playerId, systemH3 };
    // The planet count that prices a system chart is the stored chart's, never the request's.
    const existing = await model.findFirst({ where, select: { id: true, ...(!isPlanet && { totalBodiesCharted: true }) } });
    if (!existing) return reply.code(404).send({ error: 'Chart not registered.' });

    // The pilot's lock serialises the sale with every other payout, and the crew aboard take their
    // share of the reward before the pilot is credited the rest.
    const sale = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const txModel = isPlanet ? tx.planetChart : tx.systemChart;
      // Guarded on soldAt so a chart pays out at most once.
      const { count } = await txModel.updateMany({ where: { ...where, soldAt: null }, data: { soldAt: new Date() } });
      if (count !== 1) return null;
      const basePayout = isPlanet
        ? PLANET_CHART_PAYOUT
        : SYSTEM_CHART_BASE_PAYOUT + SYSTEM_CHART_PAYOUT_PER_PLANET * existing.totalBodiesCharted;
      const rewardCredits = quirkCredits(basePayout, ship.traits, 'chartPayoutMult');
      const payroll = await payrollCrewOf(tx, playerId, ship);
      const payout = deductCrewRevenueShare(payroll, ship.traits, rewardCredits, { deferred: deferCrewPay });
      const newBalance = await changeCredits(tx, playerId, payout.netCredits, {
        reason: CREDIT_REASONS.CHART_SALE, referenceId: existing.id
      });
      const settled = await recordCrewSettlement(tx, ship, payroll, {
        settlement: { kind: SETTLEMENT.CHART_SALE, chart: isPlanet ? 'PLANET' : 'SYSTEM' }, payout, deferred: deferCrewPay
      });
      const dock = await recordCrewDock(tx, { ...ship, crew: settled.crew }, dockedReceipt, { payoutSettled: true });
      return { rewardCredits, payout, newBalance, settled, ship: dock.ship, docking: dock.docking };
    });
    if (sale === null) return reply.code(409).send({ error: 'Chart has already been sold.' });
    // Morale moved: the token carries the crew as it now stands.
    const moved = sale.settled.effects.length > 0 || sale.docking.applied;
    return {
      sold: true,
      rewardCredits: sale.rewardCredits,
      newBalance: sale.newBalance,
      ...sale.payout,
      docking: sale.docking,
      ...(moved && {
        crew_morale: sale.settled.effects,
        token: await reissueToken(fastify, request,
          toLoadout(sale.ship.id, sale.ship.components, sale.ship.passengersAboard, sale.ship.traits, sale.ship.crew).ship_attributes,
          sale.ship.factions)
      })
    };
  });
}
