import fp from 'fastify-plugin';
import env from '../config/env.js';
import { createAuth } from '../lib/auth.js';
import { linkExternalAccount } from '../lib/identity.js';
import { createRefreshTokens } from '../lib/refresh-tokens.js';

const DAY_SECONDS = 24 * 60 * 60;

/**
 * Better Auth plus refresh-token rotation. Decorates `fastify.betterAuth`, `fastify.refreshTokens`,
 * `fastify.publicBaseUrl`, `fastify.googleSignIn` and `fastify.appleSignIn` (whether each provider is configured).
 * Requires the prisma and security plugins.
 */
async function identityPlugin(fastify, opts) {
  const publicBaseUrl = (opts.publicBaseUrl ?? env.BETTER_AUTH_URL ?? `http://localhost:${env.PORT}`).replace(/\/+$/, '');
  const clientId = opts.google ? opts.google.clientId : env.GOOGLE_CLIENT_ID;
  const clientSecret = opts.google ? opts.google.clientSecret : env.GOOGLE_CLIENT_SECRET;
  const nativeClientIds = (opts.google?.nativeClientIds ?? env.GOOGLE_NATIVE_CLIENT_IDS?.split(',') ?? [])
    .map((id) => id.trim()).filter(Boolean);
  const google = clientId && clientSecret ? { clientId, clientSecret, nativeClientIds } : undefined;
  const bundleId = opts.apple ? opts.apple.bundleId : env.APPLE_BUNDLE_ID;
  const apple = bundleId ? { bundleId } : undefined;
  const betterAuth = createAuth({
    prisma: fastify.prisma,
    secret: env.BETTER_AUTH_SECRET ?? fastify.authSecret,
    baseURL: publicBaseUrl,
    google,
    apple,
    sessionTtlSeconds: env.SESSION_TTL_DAYS * DAY_SECONDS,
    onAccountLinked: linkExternalAccount(fastify.prisma)
  });

  fastify.decorate('betterAuth', betterAuth);
  fastify.decorate('publicBaseUrl', publicBaseUrl);
  fastify.decorate('googleSignIn', Boolean(google));
  fastify.decorate('appleSignIn', Boolean(apple));
  fastify.decorate(
    'refreshTokens',
    createRefreshTokens({
      prisma: fastify.prisma,
      auth: betterAuth,
      refreshTtlMs: env.REFRESH_TOKEN_TTL_DAYS * DAY_SECONDS * 1000
    })
  );
}

export default fp(identityPlugin);
