import { ACCOUNT_STARTING_CREDITS } from '../config/auth.js';
import { CREDIT_REASONS, changeCredits } from './credits.js';

/**
 * Turns a guest into a linked player, keeping the same id, and grants the account starting credits.
 * It is one transaction around one guarded UPDATE: the guest conversion, the credit grant, its
 * `accountCreditsGrantedAt` record and its ledger row commit or fail together, so a retry, a double click or a
 * concurrent link can win at most once, and a link that fails (a taken email, say) grants nothing. Returns false when
 * the player was not (or no longer) a guest.
 */
export function convertGuest(prisma, playerId, data = {}) {
  return prisma.$transaction(async (tx) => await changeCredits(tx, playerId, ACCOUNT_STARTING_CREDITS, {
    reason: CREDIT_REASONS.ACCOUNT_GRANT,
    where: { isAnonymous: true },
    data: { ...data, isAnonymous: false, accountCreditsGrantedAt: new Date() }
  }) !== null);
}

/**
 * Better Auth hook target for external providers (Apple, Google, Play Games, ...): once their
 * account row exists on the player, the guest is promoted and its guest-only locks lift.
 */
export const linkExternalAccount = (prisma) => async ({ userId }) => {
  await convertGuest(prisma, userId);
};
