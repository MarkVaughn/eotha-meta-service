// Request limits of this process (each replica counts its own). An edge may limit harder (the demo's Caddy allows 20
// guest sign-ins a minute); these hold when it does not.
export const RATE_LIMIT_WINDOW_MS = 60_000;

// Requests without a valid pilot token from one client address in a window, apart from the sign-in and exempt routes.
// Generous: players behind one NAT share it.
export const ADDRESS_LIMIT = 1_800;

// Requests one signed-in pilot may make in a window, from any address, apart from the sign-in and exempt routes.
export const PILOT_LIMIT = 600;

// Sign-in routes have no pilot yet, so each is limited by client address, more tightly: they create rows or run argon2.
export const SIGN_IN_LIMITS = Object.freeze({
  'POST /auth/guest': 30,
  'POST /auth/login': 20,
  'POST /auth/register': 20,
  'POST /auth/link/email': 20,
  'POST /auth/refresh': 120,
  'POST /auth/logout': 120,
  'POST /auth/google/start': 30,
  'GET /auth/callback/google': 30,
  'POST /auth/google/exchange': 30,
  'POST /auth/google/native': 30,
  'POST /auth/apple/native': 30,
  'POST /auth/attestation/challenge': 90,
  'POST /auth/attestation/app-attest/keys': 20
});

// Signed-in routes limited more tightly than the rest, each on its own: by pilot, or by client address without a valid
// pilot token.
export const PILOT_ROUTE_LIMITS = Object.freeze({
  'POST /auth/player/reset': 5
});

// Never limited: health probes, and the engine's control plane, which presents the workload credential and must not
// lose penalty deliveries to a busy minute.
export const EXEMPT_ROUTES = Object.freeze(['/health', '/ready']);
export const EXEMPT_PREFIXES = Object.freeze(['/internal/']);

// Password sign-in, per account and client address: this many attempts without a successful one are free, then that
// address must wait between attempts on that account, doubling from LOGIN_BASE_DELAY_MS up to LOGIN_MAX_DELAY_MS. It is
// forgotten after LOGIN_FORGET_AFTER_MS without an attempt. One address guessing at an account delays only itself.
export const LOGIN_FREE_ATTEMPTS = 5;
export const LOGIN_BASE_DELAY_MS = 1_000;
export const LOGIN_MAX_DELAY_MS = 60_000;
export const LOGIN_FORGET_AFTER_MS = 15 * 60_000;

// And per account from all addresses together: this many attempts in a window, then none until the window ends. The
// delays above keep one address far below it; several addresses together can still reach it and hold the owner out
// until the window ends.
export const LOGIN_ACCOUNT_ATTEMPTS = 100;
export const LOGIN_ACCOUNT_WINDOW_MS = 15 * 60_000;

// Entries each of the two counts keeps; the least recently tried is dropped first.
export const LOGIN_MAX_TRACKED = 10_000;

// Options app.js registers the limits with. Tests that sign in many pilots from one address set `enabled: false`
// before importing it.
export const appRateLimitOptions = {};
