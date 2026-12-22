import 'dotenv/config';
import { z } from 'zod';
import { parseGatewayWsUrl } from '../lib/gateway-url.js';

// An empty variable (a blank ConfigMap value, `FOO=` in a dotenv file) counts as unset.
const optionalString = (schema) => z.preprocess((value) => (value === '' ? undefined : value), schema.optional());

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  PORT: z.coerce.number().default(3000),
  // Directory holding the shared Ed25519 keypair (private.pem, public.pem).
  KEYS_DIR: z.string().default('keys'),
  HOST: z.string().default('0.0.0.0'),
  // A second listener for the engine's control plane (/internal/...). Set, the public port stops serving those routes
  // and this one serves nothing else. Unset, they stay on the public port.
  INTERNAL_PORT: optionalString(z.coerce.number().int().min(1).max(65535)),
  // Address the internal listener binds to. Unset: HOST.
  INTERNAL_HOST: optionalString(z.string().min(1)),
  // Puts `aud` (this service and the engine) in session tokens. Off by default: turn it on only once every engine
  // expects its audience, because one that expects none refuses a token that has one.
  SESSION_TOKEN_AUDIENCE_ENABLED: z.preprocess((value) => (value === '' ? undefined : value), z.enum(['true', 'false', '1', '0']).default('false')).transform((value) => value === 'true' || value === '1'),
  // More login public keys (PEM files, comma separated) to publish in the key set and accept beside KEYS_DIR/public.pem:
  // the next key before it signs, or the last one until its tokens have expired.
  LOGIN_PUBLIC_KEY_FILES: optionalString(z.string().min(1)),
  // Ed25519 private key (PEM file) for enforcement projections and ship resume state, under ENFORCEMENT_ISSUER_KEY_ID.
  // Unset: the login key, KEYS_DIR/private.pem.
  ENFORCEMENT_PRIVATE_KEY_FILE: optionalString(z.string().min(1)),
  // Peers whose X-Forwarded-For names the client: comma-separated addresses, CIDR ranges or `loopback`, `linklocal`,
  // `uniquelocal`. The default is any private-network peer, which is where the demo's Caddy and a cluster's ingress
  // connect from.
  TRUST_PROXY: z.preprocess((value) => (value === '' ? undefined : value), z.string().default('loopback,linklocal,uniquelocal')
    .transform((value) => value.split(',').map((peer) => peer.trim()))
    .pipe(z.array(z.union(
      [z.enum(['loopback', 'linklocal', 'uniquelocal']), z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()],
      { error: 'must list addresses, CIDR ranges, loopback, linklocal or uniquelocal' }
    )))),
  // Browser origins allowed to call from another origin, comma separated. Unset: see src/lib/cors-origins.js.
  CORS_ORIGINS: optionalString(z.string().min(1)
    .refine((value) => value.split(',').every((origin) => origin.trim() !== '*'), 'must list origins; * is not accepted')),
  // Lifetime of the stateless EdDSA access token the RTSE verifies; refresh tokens renew it.
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).default(15 * 60),
  // Sliding lifetime of one refresh token; each rotation issues a fresh one.
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).default(30),
  // Hard cap on a login (Better Auth session); refresh stops here and the client signs in again.
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).default(90),
  // Better Auth's own secret. Defaults to a key derived from the Ed25519 signing key, so every
  // replica agrees on it without extra configuration.
  BETTER_AUTH_SECRET: z.string().min(32).optional(),
  // Public base URL of this service as browsers reach it, including any path a reverse proxy adds
  // (https://demo.eotha.com/api when the proxy strips /api). Sign in with Google derives its callback
  // (<BETTER_AUTH_URL>/auth/callback/google) and the browser's return address (the origin) from it.
  BETTER_AUTH_URL: optionalString(z.string().url()),
  // Sign in with Google. Both set turns the provider on; both unset leaves it off and changes nothing else.
  GOOGLE_CLIENT_ID: optionalString(z.string().min(1)),
  GOOGLE_CLIENT_SECRET: optionalString(z.string().min(1)),
  // Lets POST /auth/guest and POST /auth/login run without a registered device-attestation verifier
  // outside development (a browser demo cannot attest). Off by default; a registered verifier still applies.
  ALLOW_UNATTESTED_SIGNIN: z.preprocess((value) => (value === '' ? undefined : value), z.enum(['true', 'false']).default('false')).transform((value) => value === 'true'),
  // The same, for one kind of sign-in: guests (POST /auth/guest) or email and password (POST /auth/login and the
  // development-only /auth/register). Unset, each follows ALLOW_UNATTESTED_SIGNIN; set, it replaces it for that kind.
  ALLOW_UNATTESTED_GUEST_SIGNIN: optionalString(z.enum(['true', 'false']).transform((value) => value === 'true')),
  ALLOW_UNATTESTED_PASSWORD_SIGNIN: optionalString(z.enum(['true', 'false']).transform((value) => value === 'true')),
  // Both set registers the Play Integrity verifier, which every guest and password sign-in must then pass: the
  // Android app's package name, and the JSON key file of a Google service account that may decode its tokens.
  PLAY_INTEGRITY_PACKAGE_NAME: optionalString(z.string().regex(/^[A-Za-z0-9_.]+$/, 'must be an Android package name')),
  PLAY_INTEGRITY_CREDENTIALS_FILE: optionalString(z.string().min(1)),
  // Set registers the App Attest verifier and lets iPhones register keys: the app identity, `<team id>.<bundle id>`.
  APP_ATTEST_APP_ID: optionalString(z.string().regex(/^[A-Z0-9]{10}\.[A-Za-z0-9.-]+$/, 'must be <10-character team id>.<bundle id>')),
  // TestFlight and App Store builds attest in Apple's `production` environment; builds run from Xcode in `development`.
  APP_ATTEST_ENVIRONMENT: z.preprocess((value) => (value === '' ? undefined : value), z.enum(['production', 'development']).default('production')),
  // All three set registers the DeviceCheck verifier: the team id, and the id and .p8 file of a key with DeviceCheck.
  // It proves less than App Attest, and an iPhone may then use either (README "DeviceCheck").
  DEVICE_CHECK_TEAM_ID: optionalString(z.string().min(1)),
  DEVICE_CHECK_KEY_ID: optionalString(z.string().min(1)),
  DEVICE_CHECK_PRIVATE_KEY_FILE: optionalString(z.string().min(1)),
  DEVICE_CHECK_ENVIRONMENT: z.preprocess((value) => (value === '' ? undefined : value), z.enum(['production', 'development']).default('production')),
  // Set turns on Sign in with Apple for the iPhone app: its bundle id, the audience of Apple's ID tokens.
  APPLE_BUNDLE_ID: optionalString(z.string().regex(/^[A-Za-z0-9.-]+$/, 'must be a bundle id')),
  // Further Google OAuth client ids (comma separated, the iOS client's say) whose native ID tokens are accepted beside
  // GOOGLE_CLIENT_ID's.
  GOOGLE_NATIVE_CLIENT_IDS: optionalString(z.string().min(1)),
  // Refuses, on writes, a session token whose `authority_revision` is behind the pilot's (401 `token_stale`). Off by
  // default: turn it on only once the clients refresh their token and retry on that code.
  REFUSE_STALE_TOKENS: z.preprocess((value) => (value === '' ? undefined : value), z.enum(['true', 'false']).default('false')).transform((value) => value === 'true'),
  // Signs the `combat` and engines-offline claims (src/lib/combat-orders.js) into every session token and settles
  // combat outcomes (src/lib/combat-settlement.js), for engines running with RTSE_COMBAT. Off by default: tokens carry
  // no combat claim, no combat data is read and a combat outcome is refused on both settlement paths.
  COMBAT_ENABLED: z.preprocess((value) => (value === '' ? undefined : value), z.enum(['true', 'false', '1', '0']).default('false')).transform((value) => value === 'true' || value === '1'),
  // Assesses the fine of a tier 3 or 4 customs capture instead of taking it at once (eotha-contracts 1.57.0): the fine
  // is owed, settled by hail or docked (POST /game/customs/settle) or garnished from the pilot's payouts. Off by
  // default: turn it on only once every engine drops its own lockout record when a capture is settled (the last step
  // of the 1.57.0 rollout), or a paid fine would not reopen the station.
  CUSTOMS_FINE_ASSESSMENT_ENABLED: z.preprocess((value) => (value === '' ? undefined : value), z.enum(['true', 'false', '1', '0']).default('false')).transform((value) => value === 'true' || value === '1'),
  // Raw Ed25519 public key (64 hex characters) that engine-signed claims verify against. This is a
  // dedicated claim key pair, never the login key in KEYS_DIR; the engine holds the private half.
  CLAIM_PUBLIC_KEY: optionalString(z.string().regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hex characters (a raw Ed25519 public key)')),
  // File holding the same key as hex or a PEM public key; when both are set they must agree.
  CLAIM_PUBLIC_KEY_FILE: optionalString(z.string().min(1)),
  // Development workload credential for the private RTSE control plane. Production can use the
  // mTLS fingerprint allowlist instead; neither accepts a player bearer token.
  INTERNAL_RTSE_CREDENTIAL: optionalString(z.string().min(32)),
  // A second value the internal routes accept, so the engine's credential can be rotated.
  INTERNAL_RTSE_CREDENTIAL_SECONDARY: optionalString(z.string().min(32)),
  // What this service presents to the engine. Unset: INTERNAL_RTSE_CREDENTIAL.
  INTERNAL_RTSE_OUTBOUND_CREDENTIAL: optionalString(z.string().min(32)),
  // Comma-separated SHA-256 client-certificate fingerprints. mTLS is checked from the verified
  // TLS socket rather than a forwarded header, so it is safe to enable at the service boundary.
  INTERNAL_RTSE_MTLS_FINGERPRINTS: optionalString(z.string().min(1)),
  // Base URL of the engine's private internal listener (its RTSE_INTERNAL_PORT, never the public gateway), such as
  // http://eotha-rtse:9090. A new player's harbor asks it which factions control the spawn cell and its neighbors,
  // presenting the outbound credential above, as does a won fight's war privateering check. Unset (or no credential),
  // new players start with no spawn standing and no fight earns privateering.
  RTSE_INTERNAL_URL: optionalString(z.string().url().refine((value) => /^https?:$/.test(new URL(value).protocol), 'must be an http or https URL')),
  // Identifies the public key RTSE has provisioned to verify signed enforcement projections.
  ENFORCEMENT_ISSUER_KEY_ID: z.string().min(1).default('eotha-meta-service-v1'),
  // This service's own Ed25519 key (PEM file) for the records the engine verifies, each under its own signing domain:
  // MissionUnlockVoucher and AwayCrewManifest. The id is the one the engine knows its public half by. Never the login or
  // claim key; unset, no intel can be gathered and no crew manifest signed.
  INTEL_VOUCHER_PRIVATE_KEY_FILE: optionalString(z.string().min(1)),
  INTEL_VOUCHER_KEY_ID: z.string().min(1).default('eotha-meta-service-voucher-v1'),
  // Credits every registered account starts with: a new email or Google account at creation, a guest once when it links one.
  ACCOUNT_STARTING_CREDITS: z.coerce.number().int().min(0).default(500),
  // Credits a development-login pilot receives once, on its first dev login (never in production).
  DEV_STARTING_CREDITS: z.coerce.number().int().min(0).default(20_000),
  // Full WebSocket URL of the RTSE gateway handed to clients (a fixed staging host, say). Unset, it is
  // ws://localhost:8080/session; it is never derived from the request.
  GATEWAY_WS_URL: optionalString(z.string().superRefine((value, ctx) => {
    try {
      parseGatewayWsUrl(value);
    } catch (err) {
      ctx.addIssue({ code: 'custom', message: err.message });
    }
  })),
  DATABASE_URL: z.string().default('postgresql://postgres:postgres@localhost:5432/eotha_meta?schema=public')
}).superRefine((value, ctx) => {
  if (value.INTERNAL_PORT === value.PORT) {
    ctx.addIssue({ code: 'custom', path: ['INTERNAL_PORT'], message: 'INTERNAL_PORT must differ from PORT' });
  }
  if (Boolean(value.PLAY_INTEGRITY_PACKAGE_NAME) !== Boolean(value.PLAY_INTEGRITY_CREDENTIALS_FILE)) {
    ctx.addIssue({ code: 'custom', path: ['PLAY_INTEGRITY_CREDENTIALS_FILE'], message: 'PLAY_INTEGRITY_PACKAGE_NAME and PLAY_INTEGRITY_CREDENTIALS_FILE must be set together' });
  }
  const deviceCheck = [value.DEVICE_CHECK_TEAM_ID, value.DEVICE_CHECK_KEY_ID, value.DEVICE_CHECK_PRIVATE_KEY_FILE];
  if (deviceCheck.some(Boolean) && !deviceCheck.every(Boolean)) {
    ctx.addIssue({ code: 'custom', path: ['DEVICE_CHECK_PRIVATE_KEY_FILE'], message: 'DEVICE_CHECK_TEAM_ID, DEVICE_CHECK_KEY_ID and DEVICE_CHECK_PRIVATE_KEY_FILE must be set together' });
  }
  if (Boolean(value.GOOGLE_CLIENT_ID) !== Boolean(value.GOOGLE_CLIENT_SECRET)) {
    ctx.addIssue({ code: 'custom', path: ['GOOGLE_CLIENT_SECRET'], message: 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together' });
  }
  if (value.GOOGLE_CLIENT_ID && !value.BETTER_AUTH_URL && value.NODE_ENV === 'production') {
    ctx.addIssue({ code: 'custom', path: ['BETTER_AUTH_URL'], message: 'BETTER_AUTH_URL (the public base URL) is required when Sign in with Google is enabled' });
  }
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment variables:', parsed.error.format());
  process.exit(1);
}

export const env = parsed.data;
export default env;
