import { PILOT_NAME_MAX_LENGTH, PILOT_NAME_MIN_LENGTH, PORTRAIT_OPTIONS } from '../../config/pilot.js';
import { frozenPortrait, normalizePilotName, pilotNameRefusal } from '../../lib/pilot-identity.js';
import { lockActiveShip } from '../../lib/ship.js';

const oneOf = (values) => ({ type: 'string', enum: values });

const pilotSchema = {
  body: {
    type: 'object',
    required: ['pilotName', 'gender', 'portrait'],
    additionalProperties: false,
    properties: {
      pilotName: { type: 'string' },
      gender: oneOf(PORTRAIT_OPTIONS.gender),
      portrait: {
        type: 'object',
        required: ['gender', 'bodyType', 'age', 'skin', 'eyes', 'hair', 'accessories'],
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
            properties: { style: oneOf(PORTRAIT_OPTIONS.clothesStyle), color: oneOf(PORTRAIT_OPTIONS.clothesColor) }
          },
          clothesColor: oneOf(PORTRAIT_OPTIONS.clothesColor)
        }
      }
    }
  }
};

const MESSAGES = {
  pilot_name_length: `A pilot name is ${PILOT_NAME_MIN_LENGTH} to ${PILOT_NAME_MAX_LENGTH} characters.`,
  pilot_name_chars: 'A pilot name is letters and numbers, with single spaces, apostrophes or hyphens between them.',
  pilot_name_reserved: 'That name is reserved.',
  pilot_name_profane: 'That name is not allowed.',
  pilot_portrait_invalid: 'The portrait needs a clothes color and the same gender as the pilot.',
  pilot_already_named: 'This pilot already has a name.'
};
const refuse = (reply, status, code) => reply.code(status).send({ error: code, message: MESSAGES[code] });

const pilotView = ({ pilotName, pilotGender, pilotPortrait, pilotNamedAt }) => ({
  needsPilotSetup: pilotNamedAt === null,
  pilotName,
  gender: pilotGender,
  portrait: pilotPortrait
});

const PILOT_FIELDS = { pilotName: true, pilotGender: true, pilotPortrait: true, pilotNamedAt: true };

// The pilot's own identity, read and set by that pilot only: no route tells another player a pilot's name.
export default async function onboardingRoutes(fastify) {
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  const readPilot = (playerId) => prisma.player.findUnique({ where: { id: playerId }, select: PILOT_FIELDS });

  fastify.get('/onboarding/pilot', { config: { docked: 'none' } }, async (request, reply) => {
    const player = await readPilot(request.user.sub);
    if (!player) return reply.code(404).send({ error: 'player_not_found' });
    return pilotView(player);
  });

  // Names the pilot, once: the name, gender preference and portrait are fixed from then on. The starter captain and the
  // ship take the name too.
  fastify.post('/onboarding/pilot', { schema: pilotSchema, config: { docked: 'none' } }, async (request, reply) => {
    const { gender } = request.body;
    const pilotName = normalizePilotName(request.body.pilotName);
    const refused = pilotNameRefusal(pilotName);
    if (refused) return refuse(reply, 400, refused);
    const portrait = frozenPortrait(request.body.portrait);
    if (!portrait || portrait.gender !== gender) return refuse(reply, 400, 'pilot_portrait_invalid');

    const playerId = request.user.sub;
    const named = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const { count } = await tx.player.updateMany({
        where: { id: playerId, pilotNamedAt: null },
        data: { pilotName, pilotGender: gender, pilotPortrait: portrait, pilotNamedAt: new Date() }
      });
      if (count !== 1) return false;
      await tx.captain.updateMany({ where: { playerId, originType: 'STARTER' }, data: { name: pilotName } });
      await tx.spaceship.update({ where: { id: ship.id }, data: { callsign: pilotName } });
      return true;
    });
    if (!named) return refuse(reply, 409, 'pilot_already_named');
    return pilotView(await readPilot(playerId));
  });
}
