import { CATALOG, catalogEtag, etagMatches } from '../../lib/catalog.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { catalogSchema } from './catalog-schema.js';

// The tables a client would otherwise copy out of src/config. The values belong to this service; a client keeps the
// answer and asks again with the `hash` it holds as `If-None-Match`, which is answered `304` while nothing has changed.
export default async function catalogRoutes(fastify) {
  addSharedSchemas(fastify);
  fastify.addHook('onRequest', fastify.authenticate);

  fastify.get('/catalog', { schema: catalogSchema, config: { docked: 'none' } }, async (request, reply) => {
    // Private, as the route needs a login, and revalidated on every use: a revalidation is a 304 with no body.
    reply.header('etag', catalogEtag(CATALOG.hash)).header('cache-control', 'private, no-cache');
    if (etagMatches(request.headers['if-none-match'], CATALOG.hash)) return reply.code(304).send();
    return CATALOG;
  });
}
