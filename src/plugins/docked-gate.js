import fp from 'fastify-plugin';
import { DOCKED_CLASSES, carriesDockedReceipt, takesDockedReceipt } from '../lib/docked-gate.js';

// The route trees whose every route declares its docked class (src/lib/docked-gate.js).
const SCOPES = ['/game', '/ship'];
const inScope = (url) => SCOPES.some((scope) => url === scope || url.startsWith(`${scope}/`));
const methodsOf = (method) => (Array.isArray(method) ? method : [method]).map(String);

/**
 * Why a route's docked classification is wrong, or null. `routeOptions` is what an `onRoute` hook receives. A route
 * outside /game and /ship needs none. Inside, `config.docked` must be 'gated', 'exempt' or 'none'; a route that takes a
 * docked receipt cannot be 'none', a 'gated' one must take one, and an 'exempt' one names its reason in
 * `config.exemptBecause`.
 */
export function dockedClassProblem({ method, url, schema, config }) {
  if (!inScope(url)) return null;
  const route = `${methodsOf(method).join(',')} ${url}`;
  const docked = config?.docked;
  if (!DOCKED_CLASSES.includes(docked)) {
    return `${route} declares no docked class: set config.docked to ${DOCKED_CLASSES.join(', ')}.`;
  }
  const takesReceipt = takesDockedReceipt(schema);
  if (docked === 'none' && takesReceipt) return `${route} takes a docked receipt, so it must be gated or exempt, not none.`;
  if (docked === 'gated' && !takesReceipt) return `${route} is gated but takes no docked receipt to gate.`;
  if (docked === 'exempt' && !(typeof config.exemptBecause === 'string' && config.exemptBecause.trim())) {
    return `${route} is exempt from the docked gate without a reason: set config.exemptBecause.`;
  }
  return null;
}

/**
 * The deny-by-default docked gate (berth permit design §4.7). Register it before any route: every route registered
 * under /game and /ship afterwards must declare its docked class, or the server fails to start (`dockedClassProblem`).
 * `fastify.dockedRoutes` lists each one as `{ method, url, docked }` (HEAD routes Fastify adds for a GET left out).
 * A gated route that is about to answer with success to a request carrying a docked receipt, without having run the
 * gate (`dockedGateRefusal`), answers 500 instead: a gated route that forgot its gate fails loudly rather than serving
 * a pilot the dock would refuse.
 */
async function dockedGatePlugin(fastify) {
  const dockedRoutes = [];
  fastify.decorate('dockedRoutes', dockedRoutes);
  fastify.decorateRequest('dockedGate', null);

  fastify.addHook('onRoute', (routeOptions) => {
    const methods = methodsOf(routeOptions.method).filter((method) => method !== 'HEAD');
    if (methods.length === 0 || !inScope(routeOptions.url)) return;
    const problem = dockedClassProblem(routeOptions);
    if (problem) throw new Error(problem);
    for (const method of methods) dockedRoutes.push({ method, url: routeOptions.url, docked: routeOptions.config.docked });
  });

  fastify.addHook('onSend', async (request, reply, payload) => {
    if (request.routeOptions.config?.docked !== 'gated' || request.dockedGate !== null) return payload;
    if (reply.statusCode >= 400 || !carriesDockedReceipt(request)) return payload;
    request.log.error({ url: request.routeOptions.url }, 'A gated docked route answered without running the docked gate.');
    const error = new Error('The docked service could not be checked.');
    error.statusCode = 500;
    error.code = 'docked_gate_skipped';
    throw error;
  });
}

export default fp(dockedGatePlugin, { name: 'docked-gate' });
