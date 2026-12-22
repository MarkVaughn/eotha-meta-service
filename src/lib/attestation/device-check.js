import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { importPKCS8, SignJWT } from 'jose';

const API_URLS = {
  production: 'https://api.devicecheck.apple.com',
  development: 'https://api.development.devicecheck.apple.com'
};
// Apple refuses a provider token older than an hour, and one renewed too often.
const AUTH_TOKEN_MS = 30 * 60 * 1000;
const TIMEOUT_MS = 10 * 1000;
// How long a device token is remembered, so that it cannot be used twice.
export const USED_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** The private key a DeviceCheck .p8 file holds. Its error names the file and never quotes what is in it. */
export function readDeviceCheckKey(path) {
  let pem;
  try {
    pem = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`DeviceCheck key file ${path} could not be read (${err.code ?? err.name}).`);
  }
  if (!pem.includes('PRIVATE KEY')) throw new Error(`DeviceCheck key file ${path} holds no private key.`);
  return pem;
}

/**
 * Apple's `validate_device_token`, called with the team's DeviceCheck key. Resolves true for a token Apple accepts,
 * false for one it refuses as bad, and rejects for any other answer.
 *
 * @param {object} opts
 * @param {string} opts.teamId
 * @param {string} opts.keyId
 * @param {string} opts.privateKey PKCS#8 PEM (the .p8 file).
 * @param {'production'|'development'} [opts.environment]
 */
export async function createDeviceCheckValidator({ teamId, keyId, privateKey, environment = 'production', fetch = globalThis.fetch, now = Date.now }) {
  const key = await importPKCS8(privateKey, 'ES256');
  let cached;

  async function authToken() {
    if (cached && cached.expiresAt > now()) return cached.value;
    const value = await new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: keyId })
      .setIssuer(teamId)
      .setIssuedAt(Math.floor(now() / 1000))
      .sign(key);
    cached = { value, expiresAt: now() + AUTH_TOKEN_MS };
    return value;
  }

  return async (deviceToken) => {
    const response = await fetch(`${API_URLS[environment]}/v1/validate_device_token`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await authToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ device_token: deviceToken, transaction_id: randomUUID(), timestamp: now() }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (response.status === 200) return true;
    if (response.status === 400) return false;
    throw new Error(`validate_device_token answered ${response.status}`);
  };
}

/**
 * The `device-check` verifier. It proves less than App Attest: that the token was made on a genuine Apple device by an
 * app of this team. It is bound to no request, so each token is accepted once.
 *
 * @param {object} opts
 * @param {(token: string) => Promise<boolean>} opts.validate
 * @param {ReturnType<typeof import('./challenges.js').createChallengeStore>} opts.challenges
 * @returns {import('./index.js').Verifier}
 */
export function createDeviceCheckVerifier({ validate, challenges }) {
  return {
    platform: 'device-check',
    async verify({ token }) {
      if (!await validate(token)) return { ok: false, reason: 'Apple refused the device token' };
      if (!await challenges.claim(token, USED_TOKEN_TTL_MS)) return { ok: false, reason: 'device token used before' };
      return { ok: true };
    }
  };
}
