import { createHash, randomBytes } from 'node:crypto';

// Server-issued, single-use values that attestations and native ID tokens are bound to, so that none can be replayed.
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/**
 * The store of challenges (table AttestationChallenge, which keeps only hashes). A challenge is issued to one device id,
 * lives CHALLENGE_TTL_MS and is consumed once: the delete is the claim, so of concurrent uses one succeeds. Every
 * replica shares it.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 */
export function createChallengeStore(prisma, { now = Date.now } = {}) {
  return {
    /** A new challenge for `deviceId`: 32 random bytes as base64url (usable as a Play Integrity nonce). */
    async issue(deviceId) {
      const challenge = randomBytes(32).toString('base64url');
      await prisma.attestationChallenge.create({
        data: { id: sha256(challenge), deviceHash: sha256(deviceId), expiresAt: new Date(now() + CHALLENGE_TTL_MS) }
      });
      return { challenge, expiresIn: CHALLENGE_TTL_MS / 1000 };
    },

    /** True once: for a live challenge issued to this device id. */
    async consume(challenge, deviceId) {
      if (typeof challenge !== 'string' || !challenge || typeof deviceId !== 'string' || !deviceId) return false;
      const { count } = await prisma.attestationChallenge.deleteMany({
        where: { id: sha256(challenge), deviceHash: sha256(deviceId), expiresAt: { gt: new Date(now()) } }
      });
      return count === 1;
    },

    /** Records a token that carries no challenge of ours; false when it was recorded before. */
    async claim(token, ttlMs) {
      try {
        await prisma.attestationChallenge.create({ data: { id: `used:${sha256(token)}`, expiresAt: new Date(now() + ttlMs) } });
        return true;
      } catch (err) {
        if (err.code !== 'P2002') throw err;
        return false;
      }
    }
  };
}
