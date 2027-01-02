// The casino ringworld's terms (eotha-contracts 1.87.0, README "Megastructures and the casino ringworld"). Every casino
// shares them: the loan, the day's prizes and the day's leave are the pilot's, not one casino's. A client reads them from
// GET /game/casino (src/lib/casino.js).

// The docking fee, paid as a berth permit of the guild shipyard's length (src/config/docking.js) with POST /game/dock/berth.
export const CASINO_DOCKING_FEE_CREDITS = 500;

// The Inner Track. The engine runs and judges the race; the ticket carries the prize and the time to beat.
export const CASINO_RACE_ENTRY_CREDITS = 250;
export const CASINO_RACE_PRIZE_CREDITS = 1000;
export const CASINO_RACE_TARGET_MS = 75_000;
// A run is asked for within this long of buying its ticket (the contract fixes it), and the engine allows this much clock
// skew past it: until then, and the target time after, an unsettled ticket's prize counts against the day's limit.
export const CASINO_TICKET_TTL_MS = 600_000;
export const CASINO_TICKET_SKEW_MS = 5_000;

// The most prize credits one pilot is paid in a UTC day, by every game of the house.
export const CASINO_DAILY_PRIZE_LIMIT_CREDITS = 5000;
export const CASINO_DAY_MS = 86_400_000;

// Grand leave: this much for each crew member aboard below full morale, who all go to it.
export const CASINO_LEAVE_PRICE_PER_CREW_CREDITS = 50;

// The house's loan: one at a time, no interest, repaid whole. Overdue after the term, when the casino refuses docking.
export const CASINO_LOAN_CREDITS = 2000;
export const CASINO_LOAN_TERM_MS = 3 * CASINO_DAY_MS;
