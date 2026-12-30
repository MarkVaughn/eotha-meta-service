import { STATUS_CODES } from 'node:http';

/**
 * The one error handler. A client error (a failed validation, a body too large) keeps the answer Fastify gives it.
 * Anything else is logged in full and answered with a fixed body, so no database or library message reaches a client.
 */
export function errorHandler(error, request, reply) {
  const status = error.statusCode ?? error.status;
  if (status >= 400 && status < 500) {
    request.log.info({ err: error }, 'Request refused.');
    return reply.code(status).send(error);
  }
  const code = status >= 500 && status < 600 ? status : 500;
  request.log.error({ err: error }, 'Request failed.');
  return reply.code(code).send({
    statusCode: code, error: STATUS_CODES[code], code: 'internal_error', message: 'The server could not complete the request.'
  });
}
