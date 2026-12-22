export const PLATFORMS = ['play-integrity', 'app-attest', 'device-check'];

/** A refused attestation; `status` and `code` go straight to the client. */
export class AttestationError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/**
 * @typedef {object} Evidence
 * @property {string} platform  One of PLATFORMS.
 * @property {string} token     The Play Integrity token, App Attest assertion or DeviceCheck token, as sent.
 * @property {string} [deviceId] The device id from the request body, so a verifier can check that the
 *                               token's nonce / challenge was issued for this request.
 * @property {string} [keyId]    App Attest only: the key that signed the assertion.
 * @property {string} [challenge] App Attest only: the challenge the assertion signs.
 *
 * @typedef {object} Verifier
 * @property {string} platform
 * @property {(evidence: Evidence) => Promise<{ ok: boolean, reason?: string, code?: string }>} verify
 *   Resolves `{ ok: true }` only for a genuine, untampered client. Anything else (including a throw)
 *   is a refusal; `code` replaces `attestation_failed` where the client can recover by itself.
 */

/**
 * Registry of device-attestation verifiers. Strict by design: when a request cannot be verified
 * the sign-in is refused, with no restricted-token fallback. The only relaxation is an empty registry, in
 * development (the local dev flow runs without a real device) or for a check that allows unattested requests.
 */
export function createAttestationService({ development = false, log } = {}) {
  const verifiers = new Map();

  return {
    /** @param {Verifier} verifier */
    register(verifier) {
      if (!PLATFORMS.includes(verifier?.platform)) throw new Error(`Unknown attestation platform: ${verifier?.platform}`);
      if (typeof verifier.verify !== 'function') throw new Error('An attestation verifier needs a verify() function');
      verifiers.set(verifier.platform, verifier);
    },

    get configured() {
      return verifiers.size > 0;
    },

    /** The registered verifier of `platform`, if any. */
    verifier(platform) {
      return verifiers.get(platform);
    },

    /** Resolves when the evidence is accepted; throws AttestationError otherwise. */
    async check({ platform, token, deviceId, keyId, challenge, allowUnattested = false } = {}) {
      if (verifiers.size === 0) {
        if (development || allowUnattested) return;
        throw new AttestationError(503, 'attestation_unavailable');
      }
      if (typeof platform !== 'string' || typeof token !== 'string' || !token) {
        throw new AttestationError(403, 'attestation_required');
      }
      const verifier = verifiers.get(platform);
      if (!verifier) throw new AttestationError(403, 'attestation_platform_unsupported');

      let outcome;
      try {
        outcome = await verifier.verify({ platform, token, deviceId, keyId, challenge });
      } catch (err) {
        log?.error({ err, platform }, 'attestation verifier failed');
      }
      if (outcome?.ok !== true) {
        log?.warn({ platform, reason: outcome?.reason }, 'attestation refused');
        throw new AttestationError(403, outcome?.code ?? 'attestation_failed');
      }
    }
  };
}
