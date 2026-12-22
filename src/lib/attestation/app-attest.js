import { createHash, createPublicKey, verify as verifySignature, X509Certificate } from 'node:crypto';
import { APPLE_APP_ATTEST_ROOT_CA } from './apple-root.js';
import { decodeCbor, decodeCborAt } from './cbor.js';
import { AttestationError } from './index.js';

// App Attest, as Apple describes it in "Validating apps that connect to your server" and "Attestation Object Validation
// Guide" (developer.apple.com/documentation/devicecheck). See "App Attest" in the README for the threat assumptions.

// The credential certificate's extension 1.2.840.113635.100.8.2, which carries the nonce.
const NONCE_OID = Buffer.from('2a864886f763640802', 'hex');
const AAGUIDS = {
  development: Buffer.from('appattestdevelop'),
  production: Buffer.concat([Buffer.from('appattest'), Buffer.alloc(7)])
};
// rpIdHash (32), flags (1), counter (4).
const AUTH_DATA_HEAD = 37;
// ...then, in an attestation, aaguid (16) and the credential id's length (2).
const CREDENTIAL_ID_AT = AUTH_DATA_HEAD + 18;

/** Why an attestation or assertion was refused. For the log; the client is told only a code. */
export class AppAttestError extends Error {}

function check(ok, reason) {
  if (!ok) throw new AppAttestError(reason);
}

const sha256 = (...parts) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
};

// One DER element at `offset`: its tag, its content and where it ends.
function derElement(der, offset = 0) {
  check(offset + 2 <= der.length, 'malformed certificate');
  const tag = der[offset];
  let length = der[offset + 1];
  let start = offset + 2;
  if (length & 0x80) {
    const size = length & 0x7f;
    check(size >= 1 && size <= 3 && start + size <= der.length, 'malformed certificate');
    length = der.readUIntBE(start, size);
    start += size;
  }
  check(start + length <= der.length, 'malformed certificate');
  return { tag, content: der.subarray(start, start + length), end: start + length };
}

function derChildren(content) {
  const children = [];
  for (let offset = 0; offset < content.length; offset = children.at(-1).end) children.push(derElement(content, offset));
  return children;
}

// The nonce in the credential certificate: the extension holds SEQUENCE { [1] { OCTET STRING } }.
function nonceOfCertificate(der) {
  const [tbs] = derChildren(derElement(der).content);
  const extensions = derChildren(tbs.content).find(({ tag }) => tag === 0xa3);
  check(extensions, 'certificate has no extensions');
  const matches = derChildren(derElement(extensions.content).content)
    .map(({ content }) => derChildren(content))
    .filter(([id]) => id?.tag === 0x06 && id.content.equals(NONCE_OID));
  check(matches.length === 1, 'certificate has no nonce extension');
  const sequence = derElement(matches[0].at(-1).content);
  const [tagged, ...rest] = derChildren(sequence.content);
  check(sequence.tag === 0x30 && tagged?.tag === 0xa1 && rest.length === 0, 'malformed nonce extension');
  const octets = derElement(tagged.content);
  check(octets.tag === 0x04, 'malformed nonce extension');
  return octets.content;
}

// `x5c` is the credential certificate followed by its intermediates. Each must be signed by the next and the last by a
// pinned root; all must be in date, and only the credential certificate may be an end entity.
function verifyChain(x5c, roots, now) {
  check(Array.isArray(x5c) && x5c.length >= 2 && x5c.length <= 4 && x5c.every(Buffer.isBuffer), 'bad certificate chain');
  const certificates = x5c.map((der) => new X509Certificate(der));
  const last = certificates.at(-1);
  const root = roots.map((pem) => new X509Certificate(pem)).find((ca) => last.checkIssued(ca) && last.verify(ca.publicKey));
  check(root, 'chain does not end at a trusted root');
  const chain = [...certificates, root];
  chain.forEach((certificate, index) => {
    check(certificate.validFromDate <= now && now <= certificate.validToDate, 'certificate out of date');
    check(certificate.ca === index > 0, 'certificate used outside its role');
    const issuer = chain[index + 1];
    if (issuer) check(certificate.checkIssued(issuer) && certificate.verify(issuer.publicKey), 'broken certificate chain');
  });
  return certificates[0];
}

// The optional CBOR dictionary that ends the authenticator data. Category 0 is "Invalid"; the others describe how the app
// was distributed and are not enforced. Bytes that are not such a dictionary are left alone: the signature covers them.
function refuseInvalidCategory(bytes) {
  if (bytes.length === 0) return;
  let extensions;
  try {
    extensions = decodeCbor(bytes);
  } catch {
    return;
  }
  const category = extensions instanceof Map ? extensions.get('apple_validation_category_01') : undefined;
  check(!(Buffer.isBuffer(category) && category.length === 4 && category.readUInt32LE(0) === 0), 'invalid validation category');
}

// The X9.62 uncompressed point of a P-256 public key.
function pointOf(publicKey) {
  const { x, y } = publicKey.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
}

/**
 * Verifies an attestation object: the proof, made once per key, that a key in the Secure Enclave of a genuine Apple
 * device belongs to this app. Throws AppAttestError (or the parser's error) for anything else.
 *
 * @param {object} input
 * @param {Buffer} input.attestation     The object attestKey() returned.
 * @param {Buffer} input.keyId           The 32 bytes of the key identifier generateKey() returned.
 * @param {Buffer} input.clientDataHash  What the app passed to attestKey().
 * @param {string} input.appId           `<team id>.<bundle id>`.
 * @param {'production'|'development'} input.environment
 * @param {string[]} [input.roots]       Trusted roots as PEM; Apple's unless a test says otherwise.
 * @param {Date} [input.now]
 * @returns {{ publicKey: Buffer }} the attested public key, SPKI DER.
 */
export function verifyAttestation({ attestation, keyId, clientDataHash, appId, environment, roots = [APPLE_APP_ATTEST_ROOT_CA], now = new Date() }) {
  const object = decodeCbor(attestation);
  check(object instanceof Map && object.get('fmt') === 'apple-appattest', 'not an App Attest attestation');
  const authData = object.get('authData');
  const statement = object.get('attStmt');
  check(Buffer.isBuffer(authData) && statement instanceof Map, 'not an App Attest attestation');

  const certificate = verifyChain(statement.get('x5c'), roots, now);
  check(nonceOfCertificate(certificate.raw).equals(sha256(authData, clientDataHash)), 'nonce mismatch');

  const { publicKey } = certificate;
  check(publicKey.asymmetricKeyType === 'ec' && publicKey.asymmetricKeyDetails.namedCurve === 'prime256v1', 'not a P-256 key');
  check(sha256(pointOf(publicKey)).equals(keyId), 'key id does not match the certificate');

  check(authData.length >= CREDENTIAL_ID_AT + keyId.length, 'authenticator data too short');
  check(authData.subarray(0, 32).equals(sha256(appId)), 'another app');
  check(authData.readUInt32BE(33) === 0, 'counter is not zero');
  check(authData.subarray(AUTH_DATA_HEAD, AUTH_DATA_HEAD + 16).equals(AAGUIDS[environment]), 'another environment');
  check(
    authData.readUInt16BE(AUTH_DATA_HEAD + 16) === keyId.length
      && authData.subarray(CREDENTIAL_ID_AT, CREDENTIAL_ID_AT + keyId.length).equals(keyId),
    'credential id mismatch'
  );
  const [, afterKey] = decodeCborAt(authData, CREDENTIAL_ID_AT + keyId.length);
  refuseInvalidCategory(authData.subarray(afterKey));

  return { publicKey: publicKey.export({ format: 'der', type: 'spki' }) };
}

/**
 * Verifies an assertion: a signature by an attested key over `clientDataHash`, with a counter above the last one seen.
 *
 * @param {object} input
 * @param {Buffer} input.assertion       The object generateAssertion() returned.
 * @param {Buffer} input.clientDataHash  What the app passed to generateAssertion().
 * @param {Buffer} input.publicKey       SPKI DER, as verifyAttestation returned it.
 * @param {string} input.appId
 * @param {number} input.counter         The counter of the last accepted assertion, 0 before the first.
 * @returns {{ counter: number }}
 */
export function verifyAssertion({ assertion, clientDataHash, publicKey, appId, counter }) {
  const object = decodeCbor(assertion);
  check(object instanceof Map, 'not an assertion');
  const signature = object.get('signature');
  const authData = object.get('authenticatorData');
  check(Buffer.isBuffer(signature) && Buffer.isBuffer(authData) && authData.length >= AUTH_DATA_HEAD, 'not an assertion');

  const key = createPublicKey({ key: publicKey, format: 'der', type: 'spki' });
  check(verifySignature('sha256', sha256(authData, clientDataHash), key, signature), 'bad signature');
  check(authData.subarray(0, 32).equals(sha256(appId)), 'another app');
  const next = authData.readUInt32BE(33);
  check(next > counter, 'counter did not rise');
  refuseInvalidCategory(authData.subarray(AUTH_DATA_HEAD));
  return { counter: next };
}

const deviceHashOf = (deviceId) => createHash('sha256').update(deviceId).digest('hex');

/** The 32 bytes of a base64 key identifier, or null. */
function keyIdBytes(keyId) {
  const bytes = Buffer.from(typeof keyId === 'string' ? keyId : '', 'base64');
  return bytes.length === 32 && bytes.toString('base64') === keyId ? bytes : null;
}

/**
 * The `app-attest` verifier. An app registers each key once (register), then signs each sign-in with it (verify). In
 * both, the client data is the challenge string: the app passes SHA-256 of its UTF-8 bytes to attestKey() and to
 * generateAssertion(). A key answers only for the device id it was registered with.
 *
 * @param {object} opts
 * @param {string} opts.appId  `<team id>.<bundle id>`.
 * @param {'production'|'development'} [opts.environment] TestFlight and App Store builds are `production`.
 * @param {import('@prisma/client').PrismaClient} opts.prisma
 * @param {ReturnType<typeof import('./challenges.js').createChallengeStore>} opts.challenges
 * @param {string[]} [opts.roots] Tests only.
 */
export function createAppAttestVerifier({ appId, environment = 'production', prisma, challenges, roots, now = () => new Date() }) {
  const clientDataHashOf = (challenge) => sha256(Buffer.from(challenge, 'utf8'));
  const refused = (reason, code) => ({ ok: false, reason, ...(code && { code }) });

  return {
    platform: 'app-attest',

    /** Verifies a new key's attestation and stores it; throws AttestationError. */
    async register({ keyId, attestation, challenge, deviceId }) {
      // Consumed before anything is checked: a challenge answers one attempt.
      if (!await challenges.consume(challenge, deviceId)) throw new AttestationError(403, 'attestation_challenge_invalid');
      let publicKey;
      try {
        const id = keyIdBytes(keyId);
        check(id, 'malformed key id');
        ({ publicKey } = verifyAttestation({
          attestation: Buffer.from(attestation, 'base64'),
          keyId: id,
          clientDataHash: clientDataHashOf(challenge),
          appId,
          environment,
          roots,
          now: now()
        }));
      } catch (err) {
        throw Object.assign(new AttestationError(403, 'attestation_failed'), { cause: err });
      }
      try {
        await prisma.appAttestKey.create({
          data: { keyId, publicKey, environment, deviceHash: deviceHashOf(deviceId) }
        });
      } catch (err) {
        if (err.code !== 'P2002') throw err;
        throw new AttestationError(409, 'attestation_key_exists');
      }
    },

    /** Verifies the assertion of one sign-in; `token` is the base64 assertion. */
    async verify({ token, keyId, challenge, deviceId }) {
      const key = keyId ? await prisma.appAttestKey.findUnique({ where: { keyId } }) : null;
      // The app answers this code by making and registering a new key.
      if (!key || key.environment !== environment || !deviceId || key.deviceHash !== deviceHashOf(deviceId)) {
        return refused('unknown key', 'attestation_key_unknown');
      }
      if (!await challenges.consume(challenge, deviceId)) return refused('not a live challenge', 'attestation_challenge_invalid');
      let counter;
      try {
        ({ counter } = verifyAssertion({
          assertion: Buffer.from(token, 'base64'),
          clientDataHash: clientDataHashOf(challenge),
          publicKey: Buffer.from(key.publicKey),
          appId,
          counter: Number(key.counter)
        }));
      } catch (err) {
        return refused(err.message);
      }
      // Guarded on the stored counter, so of two concurrent assertions with one counter only one is accepted.
      const { count } = await prisma.appAttestKey.updateMany({
        where: { keyId, counter: { lt: BigInt(counter) } },
        data: { counter: BigInt(counter), lastUsedAt: now() }
      });
      return count === 1 ? { ok: true } : refused('counter did not rise');
    }
  };
}
