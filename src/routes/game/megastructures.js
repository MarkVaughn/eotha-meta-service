import { SETTLEMENT_TRANSACTION } from '../../config/database.js';
import { ARRIVAL_REWARD_CREDITS } from '../../config/megastructure.js';
import { H3_PATTERN } from '../../config/patterns.js';
import { trailClaimFrom, verifyTrailClaim } from '../../lib/megastructure-claim.js';
import { CLAIM_RESULT, applyTrailClaim, journalOf } from '../../lib/megastructure-trail.js';
import { shellworldTerms } from '../../lib/shellworld.js';
import { lockPilot, readActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { journalResponses, shellworldTermsResponses, trailClaimResponses } from '../../schemas/megastructures.js';
import { SECURITY } from '../../schemas/shared.js';

const journalSchema = {
  tags: ['megastructures'],
  summary: 'The megastructure trail journal',
  description: 'Every trail the pilot has, with its kind, area, step and what is known towards the next clue. Changes nothing.',
  security: SECURITY,
  response: journalResponses
};

const text = { type: 'string', maxLength: 256 };
const count = { type: 'integer', minimum: 0, maximum: 4_294_967_295 };

const claimSchema = {
  tags: ['megastructures'],
  summary: 'Relay a trail claim',
  description: 'Applies one engine-signed MegastructureTrailClaim at once. The engine delivers the same claim itself in its ship state report, so each is applied once, whichever arrives first and in whichever order the claims of a trail arrive. An arrival that closes a trail pays its reward once, and an answer naming a reward carries a reissued token.',
  security: SECURITY,
  response: trailClaimResponses,
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['claim'],
    properties: {
      // The signed fields as the engine sends them; an unused one is left out.
      claim: {
        type: 'object',
        required: ['signature'],
        properties: {
          pilotId: text,
          kind: count,
          regionH3: text,
          event: count,
          sourceRef: text,
          cellH3: text,
          systemH3: text,
          bearingSystemH3: text,
          bearingLatitude: { type: 'number' },
          bearingLongitude: { type: 'number' },
          bearingDeg: { type: 'number' },
          evidenceChancePct: count,
          evidenceGuaranteedTry: count,
          issuedAtMs: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          text,
          signature: text
        }
      }
    }
  }
};

const shellworldSchema = {
  tags: ['megastructures'],
  summary: 'A shellworld\'s terms',
  description: 'Whether this week\'s run on the shellworld in `regionH3` is used, when the shells turn, whether the pilot has cleared a core before and the exotic blueprints held. Changes nothing.',
  security: SECURITY,
  querystring: {
    type: 'object',
    additionalProperties: false,
    required: ['regionH3'],
    properties: { regionH3: { type: 'string', pattern: H3_PATTERN } }
  },
  response: shellworldTermsResponses
};

// None of these is a docked service: a trail is followed from space, and a shellworld has no dock.
const NOT_DOCKED = { docked: 'none' };

export default async function megastructureRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  fastify.get('/megastructures', { schema: journalSchema, config: NOT_DOCKED }, async (request) => ({
    trails: await journalOf(prisma, request.user.sub),
    arrival_reward_credits: ARRIVAL_REWARD_CREDITS
  }));

  fastify.get('/shellworld', { schema: shellworldSchema, config: NOT_DOCKED }, async (request) =>
    shellworldTerms(prisma, request.user.sub, request.query.regionH3, Date.now()));

  fastify.post('/megastructures/claim', { schema: claimSchema, config: NOT_DOCKED, preHandler: fastify.requireClaimKey }, async (request) => {
    const claim = trailClaimFrom(request.body.claim);
    const outcome = verifyTrailClaim(claim, { pilotId: request.user.sub, publicKey: fastify.claimKey.key })
      ? await prisma.$transaction(async (tx) => {
        await lockPilot(tx, request.user.sub);
        return applyTrailClaim(tx, request.user, claim);
      }, SETTLEMENT_TRANSACTION)
      : { result: CLAIM_RESULT.REJECTED, creditsAwarded: 0, captainXpAwarded: 0 };
    let token;
    if (outcome.creditsAwarded > 0 || outcome.captainXpAwarded > 0) {
      const ship = await readActiveShip(prisma, request.user);
      const { ship_attributes: shipAttributes } =
        toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
      token = await reissueToken(fastify, request, shipAttributes, ship.factions);
    }
    return {
      result: outcome.result,
      trail: outcome.trail,
      credits_awarded: outcome.creditsAwarded,
      captain_xp_awarded: outcome.captainXpAwarded,
      ...(token && { token })
    };
  });
}
