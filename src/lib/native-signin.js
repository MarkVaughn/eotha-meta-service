import { decodeJwt } from 'jose';
import { signedCookieValue } from './google-signin.js';

/**
 * Sign-in with the ID token the platform's own sheet returns: Google's (Android and iPhone) or Apple's. Better Auth
 * verifies the token (signature against the provider's keys, issuer, audience, age and nonce) and writes the account,
 * driven in-process like the browser flow. The nonce must be a challenge this server issued to the device id, consumed
 * once, so a captured ID token cannot be used again.
 */

/** A refusal the route answers as `{ error: code }`. */
export class NativeSignInError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

// Better Auth's error codes for what a client can cause.
const REFUSALS = {
  INVALID_TOKEN: [401, 'invalid_id_token'],
  FAILED_TO_GET_USER_INFO: [401, 'invalid_id_token'],
  USER_EMAIL_NOT_FOUND: [401, 'invalid_id_token'],
  SOCIAL_ACCOUNT_ALREADY_LINKED: [409, 'identity_already_linked'],
  LINKING_FAILED: [409, 'identity_already_linked']
};

function refusalOf(err) {
  const refusal = REFUSALS[err?.body?.code]
    // A new identity whose email another player already has: it signs in the way that player did.
    ?? (err?.body?.message === 'account not linked' ? [409, 'email_in_use'] : null);
  return refusal ? new NativeSignInError(...refusal) : err;
}

// The token's subject, unverified: used to look an account up, never to trust the token.
function subjectOf(idToken) {
  try {
    const { sub } = decodeJwt(idToken);
    return typeof sub === 'string' && sub ? sub : null;
  } catch {
    return null;
  }
}

/**
 * @param {object} deps
 * @param {import('@prisma/client').PrismaClient} deps.prisma
 * @param {ReturnType<typeof import('./auth.js').createAuth>} deps.auth
 * @param {ReturnType<typeof import('./attestation/challenges.js').createChallengeStore>} deps.challenges
 */
export function createNativeSignIn({ prisma, auth, challenges }) {
  // Better Auth links to the player of a session, so a session for the guest carries the request and then goes.
  async function link(playerId, body) {
    const context = await auth.$context;
    const session = await context.internalAdapter.createSession(playerId, true);
    try {
      const cookie = `${context.authCookies.sessionToken.name}=${signedCookieValue(session.token, context.secret)}`;
      await auth.api.linkSocialAccount({ body, headers: new Headers({ cookie }) });
    } finally {
      await context.internalAdapter.deleteSession(session.token);
    }
  }

  return {
    /**
     * With `player` (the caller of a valid access token), links the identity to it, keeping its id. Without, signs in
     * the identity's player, creating one for an identity nobody has.
     *
     * @param {object} input
     * @param {'google'|'apple'} input.provider
     * @param {{ id: string, isAnonymous: boolean } | undefined} input.player
     * @returns {Promise<{ playerId: string, created: boolean, session?: object }>} `session` is the Better Auth session
     *   a sign-in started.
     */
    async signIn({ provider, idToken, nonce, deviceId, player }) {
      if (!await challenges.consume(nonce, deviceId)) throw new NativeSignInError(401, 'invalid_nonce');
      const accountId = subjectOf(idToken);
      if (!accountId) throw new NativeSignInError(401, 'invalid_id_token');
      const known = await prisma.account.findUnique({ where: { providerId_accountId: { providerId: provider, accountId } } });
      const body = { provider, idToken: { token: idToken, nonce } };
      try {
        if (player) {
          // A linked player may only repeat its own link (a retry); Better Auth still verifies the token.
          if (!player.isAnonymous && known?.userId !== player.id) throw new NativeSignInError(409, 'already_linked');
          await link(player.id, body);
          return { playerId: player.id, created: false };
        }
        const { token } = await auth.api.signInSocial({ body, headers: new Headers() });
        const session = await prisma.authSession.findUnique({ where: { token } });
        return { playerId: session.userId, created: !known, session };
      } catch (err) {
        throw refusalOf(err);
      }
    }
  };
}
