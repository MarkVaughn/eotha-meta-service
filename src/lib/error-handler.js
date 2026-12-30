import { STATUS_CODES } from 'node:http';
import { pilotIsGone } from './player-reset.js';

/**
 * The one error handler. A client error (a failed validation, a body too large) keeps the answer Fastify gives it.
 * Anything else is logged in full and answered with a fixed body, so no database or library message reaches a client.
 * A request that failed because its pilot was reset while it ran is a 401 instead. Its pilot is the token's, or
 * `request.pilotId`, which a sign-in sets once it knows who is signing in.
 */
export async function errorHandler(error, request, reply) {
  const status = error.statusCode ?? error.status;
  if (status >= 400 && status < 500) {
    request.log.info({ err: error }, 'Request refused.');
    return reply.code(status).send(error);
  }
  const pilotId = request.pilotId ?? request.user?.sub;
  const { prisma } = request.server;
  if (pilotId && prisma && await pilotIsGone(prisma, pilotId)) {
    request.log.info({ err: error, pilotId }, 'Request failed for a pilot who was reset.');
    return reply.code(401).send({ error: 'Unauthorized credentials', code: 'session_revoked' });
  }
  const code = status >= 500 && status < 600 ? status : 500;
  request.log.error({ err: error }, 'Request failed.');
  return reply.code(code).send({
    statusCode: code, error: STATUS_CODES[code], code: 'internal_error', message: 'The server could not complete the request.'
  });
}
