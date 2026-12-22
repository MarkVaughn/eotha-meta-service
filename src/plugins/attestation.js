import fp from 'fastify-plugin';
import env from '../config/env.js';
import { createAppAttestVerifier } from '../lib/attestation/app-attest.js';
import { createChallengeStore } from '../lib/attestation/challenges.js';
import { createDeviceCheckValidator, createDeviceCheckVerifier, readDeviceCheckKey } from '../lib/attestation/device-check.js';
import { createPlayIntegrityDecoder, readServiceAccount } from '../lib/attestation/google-decode.js';
import { AttestationError, createAttestationService } from '../lib/attestation/index.js';
import { createPlayIntegrityVerifier } from '../lib/attestation/play-integrity.js';

/**
 * Device attestation for native-client sign-in. Decorates `fastify.attestation` (the verifier
 * registry, with the challenge store as `.challenges`) and `fastify.requireAttestation(signIn)`, which builds the
 * preHandler that refuses unverified `'guest'`, `'password'` or `'social'` (native Google and Apple) sign-ins.
 * Clients send `X-Attestation-Platform` and `X-Attestation-Token`, and with App Attest `X-Attestation-Key-Id` and
 * `X-Attestation-Challenge`. Each verifier is registered when it is configured. Needs the prisma plugin before it,
 * for the challenges and App Attest keys.
 *
 * @param {object} opts
 * @param {import('../lib/attestation/index.js').Verifier[]} [opts.verifiers]
 * @param {boolean} [opts.development] Overrides the NODE_ENV check (tests).
 * @param {{ guest?: boolean, password?: boolean, social?: boolean }} [opts.allowUnattested] Overrides the ALLOW_UNATTESTED_* switches (tests).
 * @param {{ packageName: string, credentialsFile: string, fetch?: typeof fetch }} [opts.playIntegrity] Overrides PLAY_INTEGRITY_* (tests).
 * @param {{ appId: string, environment?: 'production'|'development', roots?: string[] }} [opts.appAttest] Overrides APP_ATTEST_* (tests).
 * @param {{ teamId: string, keyId: string, privateKeyFile: string, environment?: 'production'|'development', fetch?: typeof fetch }} [opts.deviceCheck]
 *   Overrides DEVICE_CHECK_* (tests).
 * @param {ReturnType<typeof createChallengeStore>} [opts.challenges] Overrides the database store (tests).
 */
async function attestationPlugin(fastify, opts) {
  // The ALLOW_UNATTESTED_* switches are the explicit opt-in for a browser demo, which cannot attest: they relax
  // only the empty-registry case exactly as development does, and a registered verifier still applies.
  const allowUnattested = {
    guest: env.ALLOW_UNATTESTED_GUEST_SIGNIN ?? env.ALLOW_UNATTESTED_SIGNIN,
    password: env.ALLOW_UNATTESTED_PASSWORD_SIGNIN ?? env.ALLOW_UNATTESTED_SIGNIN,
    social: env.ALLOW_UNATTESTED_SIGNIN,
    ...opts.allowUnattested
  };
  const attestation = createAttestationService({
    development: opts.development ?? env.NODE_ENV === 'development',
    log: fastify.log
  });
  for (const verifier of opts.verifiers ?? []) attestation.register(verifier);
  const challenges = opts.challenges ?? createChallengeStore(fastify.prisma);
  attestation.challenges = challenges;

  const playIntegrity = opts.playIntegrity ?? (env.PLAY_INTEGRITY_PACKAGE_NAME && {
    packageName: env.PLAY_INTEGRITY_PACKAGE_NAME, credentialsFile: env.PLAY_INTEGRITY_CREDENTIALS_FILE
  });
  if (playIntegrity) {
    const { packageName, credentialsFile, fetch } = playIntegrity;
    const decode = await createPlayIntegrityDecoder({ packageName, account: readServiceAccount(credentialsFile), fetch });
    attestation.register(createPlayIntegrityVerifier({ packageName, decode, challenges }));
  }

  const appAttest = opts.appAttest ?? (env.APP_ATTEST_APP_ID && {
    appId: env.APP_ATTEST_APP_ID, environment: env.APP_ATTEST_ENVIRONMENT
  });
  if (appAttest) attestation.register(createAppAttestVerifier({ ...appAttest, prisma: fastify.prisma, challenges }));

  const deviceCheck = opts.deviceCheck ?? (env.DEVICE_CHECK_TEAM_ID && {
    teamId: env.DEVICE_CHECK_TEAM_ID,
    keyId: env.DEVICE_CHECK_KEY_ID,
    privateKeyFile: env.DEVICE_CHECK_PRIVATE_KEY_FILE,
    environment: env.DEVICE_CHECK_ENVIRONMENT
  });
  if (deviceCheck) {
    const { privateKeyFile, ...options } = deviceCheck;
    const validate = await createDeviceCheckValidator({ ...options, privateKey: readDeviceCheckKey(privateKeyFile) });
    attestation.register(createDeviceCheckVerifier({ validate, challenges }));
  }

  const unattested = Object.keys(allowUnattested).filter((signIn) => allowUnattested[signIn]);
  if (unattested.length && !attestation.configured && env.NODE_ENV !== 'development') {
    fastify.log.warn(`Unattested sign-in is allowed: ${unattested.join(', ')} sign-in runs without device attestation.`);
  }

  fastify.decorate('attestation', attestation);
  fastify.decorate('requireAttestation', (signIn) => async (request, reply) => {
    try {
      await attestation.check({
        platform: request.headers['x-attestation-platform'],
        token: request.headers['x-attestation-token'],
        deviceId: request.body?.deviceId,
        keyId: request.headers['x-attestation-key-id'],
        challenge: request.headers['x-attestation-challenge'],
        allowUnattested: allowUnattested[signIn]
      });
    } catch (err) {
      if (!(err instanceof AttestationError)) throw err;
      return reply.code(err.status).send({ error: err.code, code: err.code });
    }
  });
}

export default fp(attestationPlugin);
