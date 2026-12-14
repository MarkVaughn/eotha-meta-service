// How long the daily prune (src/lib/prune.js) keeps the rows of each table that otherwise grows without limit. Periods are
// far longer than the windows in which a row can still answer a replay or guard against an exploit; what each rule
// spares whatever its age is in the rule itself. Tables not listed here are never pruned: most are once-only guards
// keyed by a signed record's nonce, mission or site, which a late or repeated record still has to meet.
const DAY_MS = 24 * 60 * 60 * 1000;

export const PRUNE_INTERVAL_MS = DAY_MS;
// The first run waits, so a restart serves before it cleans.
export const PRUNE_START_DELAY_MS = 60_000;
// Rows one DELETE takes, so no statement holds its locks for long.
export const PRUNE_BATCH_SIZE = 5_000;

export const RETENTION_MS = Object.freeze({
  creditLedger: 365 * DAY_MS,
  reputationLedger: 365 * DAY_MS,
  authorityProjection: 30 * DAY_MS,
  // Since a newer lease replaced it: a sale or loss record of the old lease is accepted however late it is relayed.
  cargoLease: 180 * DAY_MS,
  // Undock receipts are fresh for 15 minutes, hail receipts for 1 and docked receipts for 5.
  undockRecord: 30 * DAY_MS,
  miningPermitRedemption: 30 * DAY_MS,
  berthPermitRedemption: 30 * DAY_MS,
  // Only the current hour's budget is ever read.
  intelBudget: 7 * DAY_MS,
  // Past the unlock's expiry.
  intelUnlock: 30 * DAY_MS,
  // Past the expiry of each.
  authSession: 7 * DAY_MS,
  refreshToken: 7 * DAY_MS,
  verification: DAY_MS
});
