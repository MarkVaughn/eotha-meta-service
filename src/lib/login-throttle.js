import { createHash } from 'node:crypto';
import { normalizeIP } from '@fastify/rate-limit';
import {
  LOGIN_ACCOUNT_ATTEMPTS, LOGIN_ACCOUNT_WINDOW_MS, LOGIN_BASE_DELAY_MS, LOGIN_FORGET_AFTER_MS, LOGIN_FREE_ATTEMPTS,
  LOGIN_MAX_DELAY_MS, LOGIN_MAX_TRACKED
} from '../config/rate-limit.js';

// The limits on password attempts at one account, in this process (see src/config/rate-limit.js): a growing delay per
// client address (an IPv6 client by its /64) and a cap across all addresses. An attempt counts when it starts, not when
// it fails, so guesses sent in parallel cannot all slip in before the first failure is known. Unknown accounts are
// tracked like real ones, so the answer does not say which exist.
export function loginThrottle({ now = Date.now, maxTracked = LOGIN_MAX_TRACKED } = {}) {
  const byAddress = new Map();
  const byAccount = new Map();
  // Hashed, so an entry has a fixed size however long the address sent.
  const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('base64');
  const keysOf = (account, ip) => {
    const name = account.toLowerCase();
    return [hash(name, normalizeIP(ip)), hash(name)];
  };
  // Re-inserted so the first key is always the least recently tried, the one dropped when the map is full.
  const remember = (map, key, value) => {
    map.delete(key);
    map.set(key, value);
    if (map.size > maxTracked) map.delete(map.keys().next().value);
  };
  return {
    size: () => byAddress.size + byAccount.size,
    // Records an attempt and returns 0, or returns the whole seconds still to wait, recording nothing.
    attempt(account, ip) {
      const [addressKey, accountKey] = keysOf(account, ip);
      const time = now();
      let seen = byAddress.get(addressKey);
      if (seen && time - seen.lastAt >= LOGIN_FORGET_AFTER_MS) seen = undefined;
      let total = byAccount.get(accountKey);
      if (total && time - total.since >= LOGIN_ACCOUNT_WINDOW_MS) total = undefined;
      const blockedUntil = Math.max(
        seen?.blockedUntil ?? 0,
        total?.count >= LOGIN_ACCOUNT_ATTEMPTS ? total.since + LOGIN_ACCOUNT_WINDOW_MS : 0
      );
      if (time < blockedUntil) return Math.ceil((blockedUntil - time) / 1000);
      const count = (seen?.count ?? 0) + 1;
      const delay = count < LOGIN_FREE_ATTEMPTS ? 0
        : Math.min(LOGIN_BASE_DELAY_MS * 2 ** (count - LOGIN_FREE_ATTEMPTS), LOGIN_MAX_DELAY_MS);
      remember(byAddress, addressKey, { count, lastAt: time, blockedUntil: time + delay });
      remember(byAccount, accountKey, { count: (total?.count ?? 0) + 1, since: total?.since ?? time });
      return 0;
    },
    succeed(account, ip) {
      const [addressKey, accountKey] = keysOf(account, ip);
      byAddress.delete(addressKey);
      byAccount.delete(accountKey);
    }
  };
}
