// The dev client on this machine, whatever port Vite or a preview server picked.
export const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/**
 * Which browser origins may call the service from another origin, as @fastify/cors's `origin` option. A page served
 * from the same origin as the API (the demo, a tunnel, the Android wrapper's WebView behind either) needs no CORS.
 *
 * `corsOrigins` (CORS_ORIGINS, comma separated, or `*`) replaces the default. Unset: any origin in development, and
 * otherwise only pages on this machine plus the origin of `publicBaseUrl` (BETTER_AUTH_URL).
 */
export function corsOrigin({ corsOrigins, nodeEnv, publicBaseUrl }) {
  if (corsOrigins) {
    const origins = corsOrigins.split(',').map((value) => value.trim().replace(/\/+$/, '')).filter(Boolean);
    return origins.includes('*') ? '*' : origins;
  }
  if (nodeEnv === 'development') return '*';
  return [LOOPBACK_ORIGIN, ...(publicBaseUrl ? [new URL(publicBaseUrl).origin] : [])];
}
