import { createNativeSignIn, NativeSignInError } from '../../lib/native-signin.js';
import { hasCredentials } from './google.js';
import { nativeSignInSchema } from './schema.js';

/**
 * POST /auth/google/native and /auth/apple/native (see src/lib/native-signin.js), one for each configured provider.
 * Attested like guest sign-in. With a guest's access token they link the identity to that guest.
 *
 * @param {import('fastify').FastifyInstance} fastify
 * @param {object} deps As registerGoogleRoutes, with `providers`, a list of 'google' and 'apple'.
 */
export function registerNativeSignInRoutes(fastify, { issueSession, clientMeta, providers }) {
  const prisma = fastify.prisma;
  const native = createNativeSignIn({ prisma, auth: fastify.betterAuth, challenges: fastify.attestation.challenges });

  for (const provider of providers) {
    fastify.post(`/${provider}/native`, {
      schema: nativeSignInSchema(provider),
      preHandler: fastify.requireAttestation('social')
    }, async (request, reply) => {
      let caller;
      if (hasCredentials(request)) {
        await fastify.authenticate(request, reply);
        if (reply.sent) return reply;
        caller = await prisma.player.findUnique({ where: { id: request.user.sub }, select: { id: true, isAnonymous: true } });
        if (!caller) return reply.code(401).send({ error: 'Unauthorized credentials' });
      }

      const { idToken, nonce, deviceId, latitude, longitude } = request.body;
      let result;
      try {
        result = await native.signIn({ provider, idToken, nonce, deviceId, player: caller });
      } catch (err) {
        if (!(err instanceof NativeSignInError)) throw err;
        return reply.code(err.status).send({ error: err.code });
      }

      request.pilotId = result.playerId;
      const player = await prisma.player.findUnique({ where: { id: result.playerId }, include: { harbor: true } });
      const login = result.session
        ? await fastify.refreshTokens.adopt(result.session)
        : await fastify.refreshTokens.start(player.id, clientMeta(request));
      reply.header('cache-control', 'no-store');
      return { ...(await issueSession(player, login, { latitude, longitude })), created: result.created };
    });
  }
}
