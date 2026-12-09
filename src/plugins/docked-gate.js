import fp from 'fastify-plugin';
import { DOCKED_CLASSES } from '../lib/docked-gate.js';

// The route trees whose every route declares its docked class (src/lib/docked-gate.js).
const SCOPES = ['/game', '/ship'];
const inScope = (url) => SCOPES.some((scope) => url === scope || url.startsWith(`${scope}/`));
const methodsOf = (method) => (Array.isArray(method) ? method : [method]).map(String);

/**
 * The deny-by-default docked gate (berth permit design §4.7). Register it before any route: every route registered
 * under /game and /ship afterwards must set `config.docked` to one of DOCKED_CLASSES, or the server fails to start.
 * `fastify.dockedRoutes` lists each one as `{ method, url, docked }` (HEAD routes Fastify adds for a GET left out).
 */
async function dockedGatePlugin(fastify) {
  const dockedRoutes = [];
  fastify.decorate('dockedRoutes', dockedRoutes);

  fastify.addHook('onRoute', ({ method, url, config }) => {
    const methods = methodsOf(method).filter((name) => name !== 'HEAD');
    if (methods.length === 0 || !inScope(url)) return;
    const docked = config?.docked;
    if (!DOCKED_CLASSES.includes(docked)) {
      throw new Error(`${methods.join(',')} ${url} declares no docked class: set config.docked to ${DOCKED_CLASSES.join(', ')}.`);
    }
    for (const name of methods) dockedRoutes.push({ method: name, url, docked });
  });
}

export default fp(dockedGatePlugin, { name: 'docked-gate' });
