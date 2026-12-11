import fp from 'fastify-plugin';
import fastifyJwt from '@fastify/jwt';
import { createPublicKey, hkdfSync, sign } from 'node:crypto';
import { readFileSync } from 'fs';
import { calculateJwkThumbprint, exportJWK } from 'jose';
import { join, resolve } from 'path';
import env from '../config/env.js';
import { MAX_REQUESTS_IN_FLIGHT_PER_PILOT } from '../config/database.js';
import { EnforcementProjection } from '../lib/contracts/penalty.js';
import { encodeResumeState, signResumeState } from '../lib/ship-state.js';
import { pilotRequestLimit } from '../lib/pilot-requests.js';

const SESSION_TOKEN_HEADER = 'x-eotha-token';
const ENFORCEMENT_PROJECTION_DOMAIN = Buffer.from('EOTHA_ENFORCEMENT_PROJECTION_V1', 'ascii');

function readKey(dir, name) {
  const path = join(dir, name);
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(
      `Signing key ${path} could not be read (${err.code ?? err.message}). ` +
      'Refusing to start without the shared Ed25519 keypair; run `pnpm run keys:generate` for local development.'
    );
  }
}

async function securityPlugin(fastify, opts) {
  const keysDir = resolve(opts.keysDir ?? env.KEYS_DIR);
  const privateKey = readKey(keysDir, 'private.pem');
  const publicKey = readKey(keysDir, 'public.pem');

  // Public half of the signing key as a JWKS, so verifiers can fetch it instead of pinning the PEM.
  // The kid (RFC 7638 thumbprint) is also stamped into every token header.
  const jwk = await exportJWK(createPublicKey(publicKey));
  const kid = await calculateJwkThumbprint(jwk);
  fastify.decorate('jwks', { keys: [{ ...jwk, kid, alg: 'EdDSA', use: 'sig' }] });
  // Secret for Better Auth, derived so every replica sharing the keypair agrees on it.
  fastify.decorate(
    'authSecret',
    Buffer.from(hkdfSync('sha256', privateKey, 'eotha-meta-service', 'better-auth-secret', 32)).toString('hex')
  );

  await fastify.register(fastifyJwt, {
    secret: {
      private: privateKey,
      public: publicKey
    },
    sign: {
      algorithm: 'EdDSA',
      issuer: 'eotha.meta-service',
      expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
      kid
    }
  });

  // Signs claims that already carry their own `exp`. Per-call sign options merge over the defaults, so the
  // configured `expiresIn` would replace it; pin `iat` and pass the remaining lifetime so `exp` comes out unchanged.
  fastify.decorate('signWithExpiry', ({ exp, ...claims }) => {
    const iat = Math.floor(Date.now() / 1000);
    return fastify.jwt.sign({ ...claims, iat }, { kid, expiresIn: Math.max(exp - iat, 1) });
  });

  // RTSE verifies these from a separately provisioned key ring. The canonical protobuf encoding
  // contains no maps and the projection builder sorts repeated fields, making the generated codec
  // deterministic for the v1 contract.
  fastify.decorate('signEnforcementProjection', (projection) => {
    const unsigned = {
      ...projection,
      issuerKeyId: env.ENFORCEMENT_ISSUER_KEY_ID,
      signature: Buffer.alloc(0)
    };
    const signature = sign(null, Buffer.concat([
      ENFORCEMENT_PROJECTION_DOMAIN,
      Buffer.from(EnforcementProjection.encode(unsigned).finish())
    ]), privateKey);
    return { ...unsigned, signature };
  });

  // The resume fields of a `SessionAdmission`, signed with the enforcement key the RTSE already holds in its ring,
  // under its own domain. `engines` is a disabled ship's restore countdown (see encodeResumeState).
  fastify.decorate('signShipResume', (row, ids, engines) => {
    const resumeState = encodeResumeState(row, ids, engines);
    return { resumeState, resumeSignature: signResumeState(resumeState, privateKey) };
  });

  // A request holds its pilot's slot from authentication until its answer is ready, which is after the handler's last
  // query. A client hanging up does not give the slot back early: the handler is still running. onResponse covers an
  // answer that never reached onSend.
  const pilotRequests = pilotRequestLimit(MAX_REQUESTS_IN_FLIGHT_PER_PILOT);
  fastify.decorate('pilotRequests', pilotRequests);
  fastify.decorateRequest('releasePilotSlot', null);
  fastify.addHook('onSend', (request, reply, payload, done) => {
    request.releasePilotSlot?.();
    done(null, payload);
  });
  fastify.addHook('onResponse', (request, reply, done) => {
    request.releasePilotSlot?.();
    done();
  });

  // Verifies the request's pilot token, setting `request.user`; resolves false without a valid one. The session JWT is
  // read from `Authorization: Bearer` and, only when no Bearer is present, from `X-Eotha-Token`. Browsers behind a
  // basic-auth tunnel (the ngrok dev client) cannot use Authorization, since it overrides their cached basic-auth login.
  // Both sources get identical signature, issuer and expiry checks from the same jwtVerify call.
  fastify.decorate('verifyPilotToken', async (request) => {
    try {
      const hasBearer = /^Bearer\s/i.test(request.headers.authorization ?? '');
      if (hasBearer) {
        await request.jwtVerify();
      } else {
        await request.jwtVerify({ extractToken: (req) => req.headers[SESSION_TOKEN_HEADER] });
      }
      return true;
    } catch (err) {
      return false;
    }
  });

  // Decorator to protect specific meta endpoints. A verified pilot with too many requests already in flight is
  // answered 429 here, before any database work.
  fastify.decorate('authenticate', async (request, reply) => {
    if (!await fastify.verifyPilotToken(request)) {
      reply.code(401).send({ error: 'Unauthorized credentials' });
      return;
    }
    const release = pilotRequests.acquire(request.user.sub);
    if (!release) {
      return reply.code(429).header('retry-after', '1')
        .send({ error: 'Too many requests in flight. Wait for one to finish.', code: 'too_many_requests_in_flight' });
    }
    request.releasePilotSlot = release;
  });
}

export default fp(securityPlugin);
