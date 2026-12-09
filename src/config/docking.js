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

// The guild shipyard's berth fee (merc-shipyard design §4.3): a dock whose docked receipt signs DOCKABLE_KIND_SHIPYARD
// does no business with a pilot until they pay this once for the docking (POST /game/dock/berth). Selling cargo or
// charts and undocking are never held back by it.
export const BERTH_FEE_CREDITS = 500;

// A paid berth also covers any docking at the same yard that begins no later than this long after the payment, so
// undocking and docking again, or a reconnect, within the hour is not charged twice.
export const BERTH_REDOCK_GRACE_MS = 3_600_000;

// How far past the meta-service clock an undock receipt's `undockedAtMs` may be before it is refused. Matches
// DOCKED_RECEIPT_MAX_SKEW_MS.
export const UNDOCK_RECEIPT_MAX_SKEW_MS = 5_000;
