const MAX_TOKEN_AGE_MS = 2 * 60 * 1000;

/**
 * Play Integrity verdict policy: accepts only an unmodified, Play-installed app on a certified
 * device, for this package, fresh, and bound to a challenge this server issued to this device id.
 *
 * The call to Google that turns the opaque token into a verdict (`decodeIntegrityToken`, which
 * needs the project's service-account credentials) is injected as `decode`; it must resolve the
 * decoded `tokenPayloadExternal` object. Keeping it out of here keeps the policy testable offline.
 *
 * The client must set the integrity request's nonce to a challenge from POST /auth/attestation/challenge, as received.
 * The challenge is consumed by the first token that passes, so a captured token cannot be replayed.
 *
 * @param {object} opts
 * @param {string} opts.packageName
 * @param {(token: string) => Promise<object>} opts.decode
 * @param {ReturnType<typeof import('./challenges.js').createChallengeStore>} opts.challenges
 * @returns {import('./index.js').Verifier}
 */
export function createPlayIntegrityVerifier({ packageName, decode, challenges, now = Date.now }) {
  return {
    platform: 'play-integrity',
    async verify({ token, deviceId }) {
      const payload = await decode(token);
      const { requestDetails, appIntegrity, deviceIntegrity } = payload ?? {};

      if (requestDetails?.requestPackageName !== packageName) return { ok: false, reason: 'wrong package' };
      const issuedAt = Number(requestDetails.timestampMillis);
      if (!Number.isFinite(issuedAt) || Math.abs(now() - issuedAt) > MAX_TOKEN_AGE_MS) {
        return { ok: false, reason: 'stale token' };
      }
      if (appIntegrity?.appRecognitionVerdict !== 'PLAY_RECOGNIZED') return { ok: false, reason: 'app not recognized' };
      if (!deviceIntegrity?.deviceRecognitionVerdict?.includes('MEETS_DEVICE_INTEGRITY')) {
        return { ok: false, reason: 'device not certified' };
      }
      // Last, so that only a token that passed everything else uses up its challenge. Google may pad the nonce.
      if (!await challenges.consume(requestDetails.nonce?.replace(/=+$/, ''), deviceId)) {
        return { ok: false, reason: 'nonce is not a live challenge', code: 'attestation_challenge_invalid' };
      }
      return { ok: true };
    }
  };
}
