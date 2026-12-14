import { createServer } from 'node:http';
import fp from 'fastify-plugin';
import env from '../config/env.js';

const INTERNAL_PREFIX = '/internal/';
// Probes answer on both listeners.
const SHARED_ROUTES = new Set(['/health', '/ready']);

/**
 * With INTERNAL_PORT set, the engine's control plane (/internal/...) has a listener of its own: it serves those routes
 * and the probes, and the public listener answers 404 for them. Unset, this registers nothing and every route stays on
 * the public listener. Decorates `fastify.listenInternal`, to call once the server is ready.
 *
 * Register it after the prisma plugin (its close hook then runs first, so requests in flight still have the database)
 * and before the routes.
 *
 * @param {object} opts
 * @param {number} [opts.port]
 * @param {string} [opts.host]
 */
async function internalListenerPlugin(fastify, opts) {
  const port = opts.port ?? env.INTERNAL_PORT;
  if (port === undefined) return;
  const host = opts.host ?? env.INTERNAL_HOST ?? env.HOST;

  const arrivedInternally = new WeakSet();
  const server = createServer((request, response) => {
    arrivedInternally.add(request);
    fastify.routing(request, response);
  });
  // As the public server has it, so the engine's pooled connections are not dropped under it.
  server.keepAliveTimeout = fastify.initialConfig.keepAliveTimeout;

  // Decided on the matched route, not the request's path, so no spelling of a URL gets round it.
  fastify.addHook('onRequest', (request, reply, done) => {
    const route = request.routeOptions.url;
    if (route === undefined || SHARED_ROUTES.has(route)
      || route.startsWith(INTERNAL_PREFIX) === arrivedInternally.has(request.raw)) {
      done();
      return;
    }
    reply.code(404).send({ message: `Route ${request.method}:${request.url} not found`, error: 'Not Found', statusCode: 404 });
  });

  fastify.decorate('listenInternal', (listen = {}) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listen.port ?? port, listen.host ?? host, () => {
      server.off('error', reject);
      resolve(server.address());
    });
  }));

  // Stop accepting along with the public server, and let requests in flight finish before the database closes.
  let closed;
  fastify.addHook('preClose', (done) => {
    if (server.listening) {
      const dropIdle = setInterval(() => server.closeIdleConnections(), 100);
      closed = new Promise((resolve) => server.close(resolve)).finally(() => clearInterval(dropIdle));
    }
    done();
  });
  fastify.addHook('onClose', async () => { await closed; });
}

export default fp(internalListenerPlugin, { name: 'eotha-internal-listener' });
