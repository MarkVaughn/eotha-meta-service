import { PILOT_NAME_MAX_LENGTH, PILOT_NAME_MIN_LENGTH, PORTRAIT_OPTIONS } from '../../config/pilot.js';
import { frozenPortrait, normalizePilotName, pilotNameRefusal } from '../../lib/pilot-identity.js';
import { ONBOARDING_STEPS, STANCES } from '../../config/onboarding.js';
import { MOTIVATIONS } from '../../config/pilot-quirks.js';
import {
  advanceOnboarding, chooseMotivation, chooseStance, createOnboarding, onboardingOf, skipOnboarding, spawnFactionOf
} from '../../lib/onboarding.js';
import { factionsClaim } from '../../lib/reputation.js';
import { lockActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import { closeExpiredMissions } from '../../lib/mission-abandon.js';
import { addSharedSchemas } from '../../schemas/index.js';
import {
  advanceResponses, motivationResponses, namePilotResponses, onboardingResponses, pilotResponses, pilotSpeciesResponses,
  playerHailsResponses, skipResponses, stanceResponses
} from '../../schemas/onboarding.js';
import { SECURITY } from '../../schemas/shared.js';

const oneOf = (values) => ({ type: 'string', enum: values });

const pilotSchema = {
  tags: ['onboarding'],
  summary: 'Name the pilot',
  description: 'Sets the pilot\'s name, gender preference and portrait, once: they are fixed from then on (a portrait saved without a species can be given one once, POST /game/onboarding/pilot/species), and the starter captain takes the name. Rolls the pilot\'s backstory and starts the story at STORY_STANCE. The answer carries a reissued token. Refused when the name or portrait is not allowed (400) or the pilot already has a name (409).',
  security: SECURITY,
  response: namePilotResponses,
  body: {
    type: 'object',
    required: ['pilotName', 'gender', 'portrait'],
    additionalProperties: false,
    properties: {
      pilotName: { type: 'string' },
      gender: oneOf(PORTRAIT_OPTIONS.gender),
      portrait: {
        type: 'object',
        required: ['gender', 'bodyType', 'age', 'skin', 'eyes', 'hair', 'accessories', 'clothes'],
        properties: {
          gender: oneOf(PORTRAIT_OPTIONS.gender),
          bodyType: oneOf(PORTRAIT_OPTIONS.bodyType),
          age: oneOf(PORTRAIT_OPTIONS.age),
          skin: oneOf(PORTRAIT_OPTIONS.skin),
          eyes: oneOf(PORTRAIT_OPTIONS.eyes),
          hair: {
            type: 'object',
            required: ['style', 'color', 'facial'],
            properties: {
              style: oneOf(PORTRAIT_OPTIONS.hairStyle),
              color: oneOf(PORTRAIT_OPTIONS.hairColor),
              facial: oneOf(PORTRAIT_OPTIONS.facialHair)
            }
          },
          accessories: { type: 'array', maxItems: PORTRAIT_OPTIONS.accessories.length, items: oneOf(PORTRAIT_OPTIONS.accessories) },
          clothes: {
            type: 'object',
            required: ['color'],
            properties: { style: oneOf(PORTRAIT_OPTIONS.clothesStyle), color: oneOf(PORTRAIT_OPTIONS.clothesColor) }
          },
          species: oneOf(PORTRAIT_OPTIONS.species)
        }
      }
    }
  }
};

const bodyOf = (properties, docs) => ({
  tags: ['onboarding'],
  security: SECURITY,
  ...docs,
  body: { type: 'object', required: Object.keys(properties), additionalProperties: false, properties }
});
const speciesSchema = bodyOf({ species: oneOf(PORTRAIT_OPTIONS.species) }, {
  summary: 'Save the species of a pilot without one',
  description: 'Adds the species to the saved portrait of a named pilot who has none, once, for a choice made before the service kept it. It is cosmetic. The same species again answers the same and changes nothing. The answer carries a reissued token. Refused when the pilot has no name or no portrait (409 pilot_portrait_missing) or already has another species (409 pilot_species_already_set).',
  response: pilotSpeciesResponses
});
const stanceSchema = bodyOf({ stance: oneOf(STANCES) }, {
  summary: 'Take a stance on the pilot\'s story',
  description: 'Records how the pilot meets the loss the backstory tells of (one of the `stanceOptions` of the onboarding view) and moves the story to MOTIVATION_SELECT. The standing the stance moves is applied with the motivation. Refused when the story is not at this step (409 onboarding_wrong_step) or the stance is not offered (400 stance_not_offered).',
  response: stanceResponses
});
const motivationSchema = bodyOf({ motivation: oneOf(MOTIVATIONS) }, {
  summary: 'Choose the pilot\'s motivation',
  description: 'Takes one of the three `offeredMotivations`: rolls its pilot quirk onto the starter captain, applies the standing the stance calls for (once) and moves the story to M0_INTRO. Refused when the story is not at this step (409 onboarding_wrong_step) or the motivation is not offered (400 motivation_not_offered).',
  response: motivationResponses
});
const advanceSchema = bodyOf({ step: oneOf(Object.keys(ONBOARDING_STEPS)) }, {
  summary: 'Complete a starter mission',
  description: 'Completes the starter mission `step` (M0 to M7) when what it asks for is on record, grants its reward once and moves to the next. Repeating a step already passed answers `granted: null` and changes nothing. Refused when the pilot is not at that step (409 onboarding_wrong_step), the step is not done yet (409 onboarding_step_incomplete) or a navigator reward has no berth and no Harbor Standby place (409 onboarding_crew_roster_full).',
  response: advanceResponses
});
const hailsSchema = bodyOf({ playerHails: { type: 'boolean' } }, {
  summary: 'Allow or refuse hails from other pilots',
  description: 'Sets whether other pilots may hail this pilot. The reissued token carries the choice to the engine.',
  response: playerHailsResponses
});
const onboardingSchema = {
  tags: ['onboarding'],
  summary: 'The pilot\'s onboarding',
  description: 'Where the pilot stands in the first-run story and starter missions: the backstory, the stances or motivations on offer and the rewards already claimed.',
  security: SECURITY,
  response: onboardingResponses
};
const readPilotSchema = {
  tags: ['onboarding'],
  summary: 'The pilot\'s identity',
  description: 'The pilot\'s name, gender preference and portrait, or nulls with needsPilotSetup true before the pilot is named. Only the pilot itself can read it.',
  security: SECURITY,
  response: pilotResponses
};
const skipSchema = {
  tags: ['onboarding'],
  summary: 'Skip the rest of the onboarding',
  description: 'Leaves the story and starter missions; rewards already granted stay and nothing more is granted. Skipping when already skipped answers the same. Refused when the pilot is not named yet or the missions are already completed (409 onboarding_wrong_step).',
  security: SECURITY,
  response: skipResponses
};

const MESSAGES = {
  pilot_name_length: `A pilot name is ${PILOT_NAME_MIN_LENGTH} to ${PILOT_NAME_MAX_LENGTH} characters.`,
  pilot_name_chars: 'A pilot name is letters and numbers, with single spaces, apostrophes or hyphens between them.',
  pilot_name_reserved: 'That name is reserved.',
  pilot_name_profane: 'That name is not allowed.',
  pilot_portrait_invalid: 'The portrait needs the same gender as the pilot.',
  pilot_already_named: 'This pilot already has a name.',
  pilot_portrait_missing: 'This pilot has no saved name and portrait yet.',
  pilot_species_already_set: 'This pilot already has a species.',
  onboarding_wrong_step: 'That is not the current step of your onboarding.',
  onboarding_step_incomplete: 'That step is not done yet.',
  onboarding_crew_roster_full: 'No berth and no Harbor Standby place is free for your navigator. Make room and retry.',
  stance_not_offered: 'That stance is not offered for this story.',
  motivation_not_offered: 'That motivation is not one of the three offered.'
};
const refuse = (reply, status, code) => reply.code(status).send({ error: code, message: MESSAGES[code] });
const STATUS = {
  onboarding_wrong_step: 409, onboarding_step_incomplete: 409, onboarding_crew_roster_full: 409,
  stance_not_offered: 400, motivation_not_offered: 400
};

const pilotView = ({ pilotName, pilotGender, pilotPortrait, pilotNamedAt }) => ({
  needsPilotSetup: pilotNamedAt === null,
  pilotName,
  gender: pilotGender,
  portrait: pilotPortrait
});

const PILOT_FIELDS = { pilotName: true, pilotGender: true, pilotPortrait: true, pilotNamedAt: true };

// The pilot's own identity, story and hail setting, read and set by that pilot only: no route tells another player a
// pilot's name. Whatever changes a token claim answers with a reissued token.
export default async function onboardingRoutes(fastify, opts) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  const readPilot = (playerId) => prisma.player.findUnique({ where: { id: playerId }, select: PILOT_FIELDS });

  fastify.get('/onboarding/pilot', { schema: readPilotSchema, config: { docked: 'none' } }, async (request, reply) => {
    const player = await readPilot(request.user.sub);
    if (!player) return reply.code(404).send({ error: 'player_not_found' });
    return pilotView(player);
  });

  // Names the pilot, once: the name, gender preference and portrait are fixed from then on, apart from a missing species
  // (below). The starter captain takes the name too.
  fastify.post('/onboarding/pilot', { schema: pilotSchema, config: { docked: 'none' } }, async (request, reply) => {
    const { gender } = request.body;
    const pilotName = normalizePilotName(request.body.pilotName);
    const refused = pilotNameRefusal(pilotName);
    if (refused) return refuse(reply, 400, refused);
    const portrait = frozenPortrait(request.body.portrait);
    if (portrait.gender !== gender) return refuse(reply, 400, 'pilot_portrait_invalid');

    const playerId = request.user.sub;
    // Asked before the transaction, so the pilot's lock is never held across a network call.
    const harbor = await prisma.spaceHarbor.findUnique({ where: { playerId } });
    const spawnFactionId = await spawnFactionOf(harbor, opts.territory ?? fastify.territory);
    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const { count } = await tx.player.updateMany({
        where: { id: playerId, pilotNamedAt: null },
        data: { pilotName, pilotGender: gender, pilotPortrait: portrait, pilotNamedAt: new Date() }
      });
      if (count !== 1) return { refused: 'pilot_already_named' };
      await tx.captain.updateMany({ where: { playerId, originType: 'STARTER' }, data: { name: pilotName } });
      await createOnboarding(tx, { playerId, pilotName, spawnFactionId });
      return { ship };
    });
    if (outcome.refused) return refuse(reply, 409, outcome.refused);
    return {
      ...pilotView(await readPilot(playerId)),
      onboarding: await onboardingOf(prisma, playerId),
      token: await tokenFor(request, outcome.ship)
    };
  });

  // Adds a species to a portrait saved without one; one already saved never changes.
  fastify.post('/onboarding/pilot/species', { schema: speciesSchema, config: { docked: 'none' } }, async (request, reply) => {
    const { species } = request.body;
    const playerId = request.user.sub;
    const outcome = await prisma.$transaction(async (tx) => {
      // Under the pilot's lock, so of two requests at once the second reads what the first saved.
      const ship = await lockActiveShip(tx, request.user);
      const { pilotNamedAt, pilotPortrait } = await tx.player.findUnique({ where: { id: playerId }, select: PILOT_FIELDS });
      if (!pilotNamedAt || !pilotPortrait) return { refused: 'pilot_portrait_missing' };
      if (!pilotPortrait.species) {
        await tx.player.update({ where: { id: playerId }, data: { pilotPortrait: { ...pilotPortrait, species } } });
      } else if (pilotPortrait.species !== species) {
        return { refused: 'pilot_species_already_set' };
      }
      return { ship };
    });
    if (outcome.refused) return refuse(reply, 409, outcome.refused);
    return { ...pilotView(await readPilot(playerId)), token: await tokenFor(request, outcome.ship) };
  });

  // The token of `ship` as it now stands (lockActiveShip's result, its factions claim read again).
  async function tokenFor(request, ship) {
    const loadout = toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
    return reissueToken(fastify, request, loadout.ship_attributes, await factionsClaim(prisma, request.user.sub));
  }

  // Runs `step(tx, ship)` under the pilot's lock and answers with the onboarding it leaves, the pilot's balance and a
  // reissued token. The ship is read again after the step, so the token carries a quirk or a navigator it added.
  async function stepRoute(request, reply, step) {
    const playerId = request.user.sub;
    const outcome = await prisma.$transaction(async (tx) => {
      const result = await step(tx, await lockActiveShip(tx, request.user));
      if (result.refused) return result;
      return { ...result, ship: await lockActiveShip(tx, request.user) };
    });
    if (outcome.refused) return refuse(reply, STATUS[outcome.refused], outcome.refused);
    const { ship, granted } = outcome;
    const { credits } = await prisma.player.findUnique({ where: { id: playerId }, select: { credits: true } });
    return {
      onboarding: await onboardingOf(prisma, playerId),
      ...(granted !== undefined && { granted }),
      credits,
      token: await tokenFor(request, ship)
    };
  }

  fastify.get('/onboarding', { schema: onboardingSchema, config: { docked: 'none' } }, async (request) => onboardingOf(prisma, request.user.sub));

  fastify.post('/onboarding/stance', { schema: stanceSchema, config: { docked: 'none' } }, (request, reply) =>
    stepRoute(request, reply, (tx) => chooseStance(tx, request.user.sub, request.body.stance)));

  fastify.post('/onboarding/motivation', { schema: motivationSchema, config: { docked: 'none' } }, (request, reply) =>
    stepRoute(request, reply, (tx) => chooseMotivation(tx, request.user.sub, request.body.motivation)));

  // Completes a starter mission this service has the record of, granting its reward once.
  fastify.post('/onboarding/advance', { schema: advanceSchema, config: { docked: 'none' } }, async (request, reply) => {
    // A step may ask for a held mission; an expired one is closed first and does not count.
    await closeExpiredMissions(prisma, request.user.sub);
    return stepRoute(request, reply, (tx, ship) => advanceOnboarding(tx, request.user.sub, ship, request.body.step));
  });

  fastify.post('/onboarding/skip', { schema: skipSchema, config: { docked: 'none' } }, (request, reply) =>
    stepRoute(request, reply, (tx) => skipOnboarding(tx, request.user.sub)));

  // Whether other pilots may hail this one. The reissued token carries the choice to the engine.
  fastify.post('/settings/player-hails', { schema: hailsSchema, config: { docked: 'none' } }, async (request) => {
    const { playerHails } = request.body;
    const ship = await prisma.$transaction(async (tx) => {
      const locked = await lockActiveShip(tx, request.user);
      await tx.player.update({ where: { id: request.user.sub }, data: { playerHails } });
      return locked;
    });
    return { playerHails, token: await tokenFor(request, ship) };
  });
}
