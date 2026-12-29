import { findDeparture, recordDeparture } from '../../lib/departure.js';
import { lockActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import { isUndockReceiptFresh, undockReceiptNonceKey, undockReceiptSchema, verifyUndockReceipt } from '../../lib/undock-receipt.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { SECURITY } from '../../schemas/shared.js';
import { undockResponses } from '../../schemas/undock.js';

const undockSchema = {
  tags: ['undock'],
  summary: 'Apply the engine\'s undock receipt',
  description: 'Relays the engine-signed undock receipt (`undockReceipt`) proving the pilot cast off from a station or outpost. Applies the departure once per receipt: the FLAKY crew departure roll (crew held by customs do not roll), the crew\'s flight clock and the station\'s sighting log. A repeat of a receipt answers what the first did (replayed true) and changes nothing, even after its window has passed; the engine\'s ship state report applies the same receipt, and whichever arrives first wins. Refused when the receipt is not valid for this pilot (403 undock_receipt_invalid) or a first application is too old, from the future or inconsistent (403 undock_receipt_expired). Not gated by a docked receipt.',
  security: SECURITY,
  response: undockResponses,
  body: {
    type: 'object',
    required: ['undockReceipt'],
    additionalProperties: false,
    properties: { undockReceipt: undockReceiptSchema }
  }
};

// Applies the engine's signed proof that the pilot cast off from a station or outpost: the one place the FLAKY
// departure roll happens, so a mining-only departure rolls as a mission one does and no departure rolls twice. The
// receipt is single-use per (player, nonce): a repeat answers what the first did and changes nothing. The engine
// delivers the same receipt in its ship state report, and whichever arrives first applies it. This relay never changes
// the stored ship state.
export default async function undockRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  fastify.post('/ship/undock', {
    schema: undockSchema,
    config: { docked: 'exempt' },
    preHandler: fastify.requireClaimKey
  }, async (request, reply) => {
    const { undockReceipt: receipt } = request.body;
    const playerId = request.user.sub;
    const nowMs = Date.now();

    // Stateless checks first, so a refused receipt touches nothing.
    if (receipt.pilotId !== playerId || !verifyUndockReceipt(receipt, fastify.claimKey.key)) {
      return reply.code(403).send({ error: 'The undock receipt is not valid for this pilot.', code: 'undock_receipt_invalid' });
    }
    const nonce = undockReceiptNonceKey(receipt);

    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      // The pilot lock serialises this lookup with every other apply of the pilot's, so a nonce is applied once.
      const previous = await findDeparture(tx, playerId, nonce);
      if (previous) {
        return { ship, departed: previous.departedCrewIds, undockedAtMs: Number(previous.undockedAtMs), replayed: true };
      }
      // A replay is answered above even once its window has passed; only a first application must be fresh.
      if (!isUndockReceiptFresh(receipt, nowMs)) {
        return { failure: { error: 'The undock receipt has expired. Request it again and retry.', code: 'undock_receipt_expired' } };
      }
      const departure = await recordDeparture(tx, ship, receipt, { nonce, nowMs });
      return { ...departure, undockedAtMs: receipt.undockedAtMs, replayed: false };
    });

    if (outcome.failure) return reply.code(403).send(outcome.failure);
    const { ship } = outcome;
    // A replay's ship is as it stands now: crew a first application removed are already gone from it.
    const { ship_attributes } = toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
    return {
      undocked_at_ms: outcome.undockedAtMs,
      departed_crew: outcome.departed,
      replayed: outcome.replayed,
      token: await reissueToken(fastify, request, ship_attributes, ship.factions)
    };
  });
}
