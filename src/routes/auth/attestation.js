import { AttestationError } from '../../lib/attestation/index.js';
import { appAttestKeySchema, challengeSchema } from './schema.js';

/**
 * What a native app needs before it can sign in: a challenge, and on iPhone the registration of its App Attest key.
 * Neither needs a token.
 *
 * @param {import('fastify').FastifyInstance} fastify
 */
export function registerAttestationRoutes(fastify) {
  fastify.post('/attestation/challenge', { schema: challengeSchema }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return fastify.attestation.challenges.issue(request.body.deviceId);
  });

  fastify.post('/attestation/app-attest/keys', { schema: appAttestKeySchema }, async (request, reply) => {
    const verifier = fastify.attestation.verifier('app-attest');
    if (!verifier) return reply.code(503).send({ error: 'attestation_unavailable', code: 'attestation_unavailable' });
    try {
      await verifier.register(request.body);
    } catch (err) {
      if (!(err instanceof AttestationError)) throw err;
      request.log.warn({ reason: err.cause?.message ?? err.code }, 'App Attest key refused');
      return reply.code(err.status).send({ error: err.code, code: err.code });
    }
    return reply.code(201).send({ keyId: request.body.keyId });
  });
}
