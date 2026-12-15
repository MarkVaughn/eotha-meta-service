import { readFileSync } from 'node:fs';
import { importPKCS8, SignJWT } from 'jose';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API_URL = 'https://playintegrity.googleapis.com/v1';
const SCOPE = 'https://www.googleapis.com/auth/playintegrity';
const ASSERTION_SECONDS = 60 * 60;
const EXPIRY_MARGIN_MS = 60 * 1000;
const TIMEOUT_MS = 10 * 1000;

/** The service account a JSON key file holds. Its errors name the file and never quote what is in it. */
export function readServiceAccount(path) {
  let account;
  try {
    account = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`Service account key file ${path} could not be read as JSON (${err.code ?? err.name}).`);
  }
  if (typeof account?.client_email !== 'string' || typeof account.private_key !== 'string') {
    throw new Error(`Service account key file ${path} has no client_email and private_key.`);
  }
  return account;
}

async function answerOf(response, call) {
  if (!response.ok) throw new Error(`${call} answered ${response.status}`);
  return response.json();
}

/**
 * The `decode` of createPlayIntegrityVerifier: Google's `decodeIntegrityToken`, called as a service account
 * (OAuth 2.0 JWT bearer grant). The access token is kept until shortly before it expires.
 *
 * @param {object} opts
 * @param {string} opts.packageName
 * @param {{ client_email: string, private_key: string }} opts.account
 * @returns {Promise<(token: string) => Promise<object|undefined>>} rejects at once when the key is unusable
 */
export async function createPlayIntegrityDecoder({ packageName, account, fetch = globalThis.fetch, now = Date.now }) {
  const key = await importPKCS8(account.private_key, 'RS256');
  let cached;

  async function accessToken() {
    if (cached && cached.expiresAt > now()) return cached.value;
    const issuedAt = Math.floor(now() / 1000);
    const assertion = await new SignJWT({ scope: SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(account.client_email)
      .setAudience(TOKEN_URL)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + ASSERTION_SECONDS)
      .sign(key);
    const grant = await answerOf(await fetch(TOKEN_URL, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    }), 'The Google token endpoint');
    cached = { value: grant.access_token, expiresAt: now() + grant.expires_in * 1000 - EXPIRY_MARGIN_MS };
    return cached.value;
  }

  return async (integrityToken) => {
    const answer = await answerOf(await fetch(`${API_URL}/${packageName}:decodeIntegrityToken`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ integrityToken }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    }), 'decodeIntegrityToken');
    return answer.tokenPayloadExternal;
  };
}
