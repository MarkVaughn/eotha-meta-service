import fp from 'fastify-plugin';
import rateLimit from '@fastify/rate-limit';
import {
  ADDRESS_LIMIT, EXEMPT_PREFIXES, EXEMPT_ROUTES, PILOT_LIMIT, PILOT_ROUTE_LIMITS, RATE_LIMIT_WINDOW_MS, SIGN_IN_LIMITS
} from '../config/rate-limit.js';
import { loginThrottle } from '../lib/login-throttle.js';

const isExempt = (request) => {
  if (request.method === 'OPTIONS') return true;
  const url = request.routeOptions.url;
  return url !== undefined && (EXEMPT_ROUTES.includes(url) || EXEMPT_PREFIXES.some((prefix) => url.startsWith(prefix)));
};

/**
 * The service's own request limits (src/config/rate-limit.js): sign-in routes by client address; everything else by
 * pilot when the request carries a valid pilot token, and by client address when it does not, with a tighter count of
 * their own for the routes of PILOT_ROUTE_LIMITS. The address is
 * `request.ip`, so Fastify's `trustProxy` (TRUST_PROXY) decides whose X-Forwarded-For is believed.
 *
 * Needs `fastify.verifyPilotToken` (src/plugins/security.js) by the time a request arrives. Decorates
 * `fastify.loginThrottle`, the delay between password attempts of POST /auth/login. Register it before the routes.
 *
 * @param {object} opts
 * @param {boolean} [opts.enabled] `false` registers nothing (tests).
 * @param {number} [opts.addressLimit]
 * @param {number} [opts.pilotLimit]
 * @param {Record<string, number>} [opts.signInLimits] Keyed `METHOD /route`.
 * @param {() => number} [opts.now] The login delay's clock (tests).
 */
async function rateLimitPlugin(fastify, opts) {
  if (opts.enabled === false) return;
  await fastify.register(rateLimit, { global: false });

  const limiter = (max, keyGenerator) => fastify.createRateLimit({
    max, timeWindow: RATE_LIMIT_WINDOW_MS, ...(keyGenerator && { keyGenerator })
  });
  // Without a keyGenerator the plugin keys on request.ip, grouping an IPv6 client by its /64.
  const byAddress = limiter(opts.addressLimit ?? ADDRESS_LIMIT);
  const bySignInRoute = new Map(Object.entries(opts.signInLimits ?? SIGN_IN_LIMITS).map(([route, max]) => [route, limiter(max)]));
  const byPilot = limiter(opts.pilotLimit ?? PILOT_LIMIT, (request) => request.user.sub);

  const byPilotRoute = new Map(Object.entries(PILOT_ROUTE_LIMITS).map(([route, max]) => [
    route, limiter(max, (request) => request.user?.sub ?? request.ip)
  ]));

  // An instance hook, so it runs before every route's own hooks: a flood of bad tokens is counted too.
  fastify.addHook('onRequest', async (request, reply) => {
    if (isExempt(request)) return;
    const route = `${request.method} ${request.routeOptions.url}`;
    let check = bySignInRoute.get(route);
    if (!check) {
      const signedIn = await fastify.verifyPilotToken(request);
      check = byPilotRoute.get(route) ?? (signedIn ? byPilot : byAddress);
    }
    const { isExceeded, ttlInSeconds } = await check(request);
    if (!isExceeded) return;
    return reply.code(429).header('retry-after', String(ttlInSeconds))
      .send({ error: 'Too many requests. Wait and try again.', code: 'rate_limited' });
  });

  fastify.decorate('loginThrottle', loginThrottle({ now: opts.now }));
}

export default fp(rateLimitPlugin, { name: 'eotha-rate-limit' });
