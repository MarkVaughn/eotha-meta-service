// Request limits of this process (each replica counts its own). An edge may limit harder (the demo's Caddy allows 20
// guest sign-ins a minute); these hold when it does not.
export const RATE_LIMIT_WINDOW_MS = 60_000;

// Every request from one client address in a window, apart from the exempt routes. Generous: players behind one NAT
// share it.
export const ADDRESS_LIMIT = 1_800;

// Requests one signed-in pilot may make in a window, from any address.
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
  'POST /auth/google/exchange': 30
});

// Never limited: health probes, and the engine's control plane, which presents the workload credential and must not
// lose penalty deliveries to a busy minute.
export const EXEMPT_ROUTES = Object.freeze(['/health', '/ready']);
export const EXEMPT_PREFIXES = Object.freeze(['/internal/']);

// Password sign-in, per account: this many attempts without a successful one are free, then the account must wait
// between attempts, doubling from LOGIN_BASE_DELAY_MS up to LOGIN_MAX_DELAY_MS. An account is forgotten after
// LOGIN_FORGET_AFTER_MS without an attempt. A delay rather than a lockout, so nobody can shut an owner out for long.
export const LOGIN_FREE_ATTEMPTS = 5;
export const LOGIN_BASE_DELAY_MS = 1_000;
export const LOGIN_MAX_DELAY_MS = 60_000;
export const LOGIN_FORGET_AFTER_MS = 15 * 60_000;
export const LOGIN_MAX_TRACKED_ACCOUNTS = 10_000;
