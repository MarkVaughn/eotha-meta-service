// How long a docked receipt, signed by the engine, is honoured after its `issuedAtMs`: 5 minutes, so a pilot has
// time to fetch the receipt and finish a docked-only action. A receipt is reusable inside this window (it is not
// single-use), so this is also the real bound on how long after undocking a docked-only action (an upgrade, a
// hire, an unlock) can still be redeemed. The docking duration itself is unchanged.
export const DOCKED_RECEIPT_TTL_MS = 300_000;

// Engine and meta-service clocks may disagree by this much before a receipt from the "future" is
// refused. Deliberately tighter than the mission claims' 60 s, which would double the window.
export const DOCKED_RECEIPT_MAX_SKEW_MS = 5_000;

// How long after its `undockedAtMs` the client relay still accepts a signed undock receipt. The engine's ship state
// report applies an older one, but without the FLAKY departure roll or the sighting (src/lib/departure.js). It
// matches the 15 minute window that roll is bucketed on (src/lib/crew-docking.js).
export const UNDOCK_RECEIPT_TTL_MS = 900_000;

// The guild shipyard's berth fee (merc-shipyard design §4.3): the price of a berth permit (POST /game/dock/berth), the
// signed permission a guild shipyard docks a pilot with (eotha-contracts 1.45.0 BerthPermit). A docking at a yard
// that no permit covers does no business with the pilot. Selling cargo or charts and undocking are never held back by it.
export const BERTH_FEE_CREDITS = 500;

// How long a berth permit is valid from its issue: one hour, fixed by the contract (`expires_at_ms` is exactly
// `issued_at_ms` + 3_600_000). The pilot may dock, undock and dock again at the yard for that hour.
export const BERTH_PERMIT_TTL_MS = 3_600_000;

// A berth payment while the pilot already holds a permit for the same yard with at least this long left is answered
// with that permit and charges nothing; within its last 10 minutes a new hour is sold at full price.
export const BERTH_PERMIT_RENEW_MS = 600_000;

// The clock skew a berth permit's window allows either side, as the engine allows it (the contract's 5 s).
export const BERTH_PERMIT_SKEW_MS = 5_000;

// A legacy `BerthPayment` (paid after docking, before berth permits) covers any docking at the same yard that
// completes no later than this long after the payment. Read-only: no payment is recorded any more.
export const BERTH_REDOCK_GRACE_MS = 3_600_000;

// How far past the meta-service clock an undock receipt's `undockedAtMs` may be before it is refused. Matches
// DOCKED_RECEIPT_MAX_SKEW_MS.
export const UNDOCK_RECEIPT_MAX_SKEW_MS = 5_000;
