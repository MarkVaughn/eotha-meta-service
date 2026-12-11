import fp from 'fastify-plugin';
import rateLimit from '@fastify/rate-limit';
import env from '../config/env.js';
import {
  ADDRESS_LIMIT, EXEMPT_PREFIXES, EXEMPT_ROUTES, PILOT_LIMIT, RATE_LIMIT_WINDOW_MS, SIGN_IN_LIMITS
} from '../config/rate-limit.js';
import { loginThrottle } from '../lib/login-throttle.js';

const isExempt = (request) => {
  if (request.method === 'OPTIONS') return true;
  const url = request.routeOptions.url;
  return url !== undefined && (EXEMPT_ROUTES.includes(url) || EXEMPT_PREFIXES.some((prefix) => url.startsWith(prefix)));
};

/**
 * The service's own request limits (src/config/rate-limit.js): by client address for sign-in routes and as a ceiling
 * on everything else, and by pilot once a request is authenticated. The address is `request.ip`, so Fastify's
 * `trustProxy` (TRUST_PROXY) decides whose X-Forwarded-For is believed.
 *
 * Decorates `fastify.limitPilot(request, reply)`, which `fastify.authenticate` calls: it resolves true after answering
 * 429, and false when the request may go on. Also `fastify.loginThrottle`, the per-account delay of POST /auth/login.
 * Register it before the routes. RATE_LIMIT_ENABLED=false registers nothing.
 *
 * @param {object} opts
 * @param {boolean} [opts.enabled]
 * @param {number} [opts.addressLimit]
 * @param {number} [opts.pilotLimit]
 * @param {Record<string, number>} [opts.signInLimits] Keyed `METHOD /route`.
 * @param {() => number} [opts.now] The login delay's clock (tests).
 */
async function rateLimitPlugin(fastify, opts) {
  if (!(opts.enabled ?? env.RATE_LIMIT_ENABLED)) return;
  await fastify.register(rateLimit, { global: false });

  const limiter = (max, keyGenerator) => fastify.createRateLimit({
    max, timeWindow: RATE_LIMIT_WINDOW_MS, ...(keyGenerator && { keyGenerator })
  });
  // Without a keyGenerator the plugin keys on request.ip, grouping an IPv6 client by its /64.
  const byAddress = limiter(opts.addressLimit ?? ADDRESS_LIMIT);
  const bySignInRoute = new Map(Object.entries(opts.signInLimits ?? SIGN_IN_LIMITS).map(([route, max]) => [route, limiter(max)]));
  const byPilot = limiter(opts.pilotLimit ?? PILOT_LIMIT, (request) => request.user.sub);

  async function refuseOver(check, request, reply) {
    const { isExceeded, ttlInSeconds } = await check(request);
    if (!isExceeded) return false;
    reply.code(429).header('retry-after', String(ttlInSeconds))
      .send({ error: 'Too many requests. Wait and try again.', code: 'rate_limited' });
    return true;
  }

  // An instance hook, so it runs before every route's own hooks: a flood of bad tokens is counted too.
  fastify.addHook('onRequest', async (request, reply) => {
    if (isExempt(request)) return;
    const check = bySignInRoute.get(`${request.method} ${request.routeOptions.url}`) ?? byAddress;
    if (await refuseOver(check, request, reply)) return reply;
  });

  fastify.decorate('limitPilot', (request, reply) => refuseOver(byPilot, request, reply));
  fastify.decorate('loginThrottle', loginThrottle({ now: opts.now }));
}

export default fp(rateLimitPlugin, { name: 'eotha-rate-limit' });
