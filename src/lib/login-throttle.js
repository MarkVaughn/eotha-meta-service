import { createHash } from 'node:crypto';
import {
  LOGIN_BASE_DELAY_MS, LOGIN_FORGET_AFTER_MS, LOGIN_FREE_ATTEMPTS, LOGIN_MAX_DELAY_MS, LOGIN_MAX_TRACKED_ACCOUNTS
} from '../config/rate-limit.js';

// The growing delay between password attempts on one account, in this process (see src/config/rate-limit.js). An
// attempt counts when it starts, not when it fails, so guesses sent in parallel cannot all slip in before the first
// failure is known. Unknown addresses are tracked like real ones, so the answer does not say which exist.
export function loginThrottle({ now = Date.now, maxAccounts = LOGIN_MAX_TRACKED_ACCOUNTS } = {}) {
  const accounts = new Map();
  // Hashed, so an entry has a fixed size however long the address sent.
  const keyOf = (account) => createHash('sha256').update(account.toLowerCase()).digest('base64');
  return {
    size: () => accounts.size,
    // Records an attempt and returns 0, or returns the whole seconds still to wait, recording nothing.
    attempt(account) {
      const key = keyOf(account);
      const time = now();
      let seen = accounts.get(key);
      if (seen && time - seen.lastAt >= LOGIN_FORGET_AFTER_MS) seen = undefined;
      if (seen && time < seen.blockedUntil) return Math.ceil((seen.blockedUntil - time) / 1000);
      const count = (seen?.count ?? 0) + 1;
      const delay = count < LOGIN_FREE_ATTEMPTS ? 0
        : Math.min(LOGIN_BASE_DELAY_MS * 2 ** (count - LOGIN_FREE_ATTEMPTS), LOGIN_MAX_DELAY_MS);
      // Re-inserted so the first key is always the least recently tried, the one dropped when the map is full.
      accounts.delete(key);
      accounts.set(key, { count, lastAt: time, blockedUntil: time + delay });
      if (accounts.size > maxAccounts) accounts.delete(accounts.keys().next().value);
      return 0;
    },
    succeed(account) {
      accounts.delete(keyOf(account));
    }
  };
}
