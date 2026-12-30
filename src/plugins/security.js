import fp from 'fastify-plugin';
import fastifyJwt from '@fastify/jwt';
import { createPrivateKey, createPublicKey, hkdfSync, sign } from 'node:crypto';
import { readFileSync } from 'fs';
import { calculateJwkThumbprint, exportJWK } from 'jose';
import { join, resolve } from 'path';
import env from '../config/env.js';
import { MAX_REQUESTS_IN_FLIGHT_PER_PILOT } from '../config/database.js';
import { ENGINE_AUDIENCE, META_AUDIENCE, SESSION_TOKEN_USE, TOKEN_ISSUER } from '../config/tokens.js';
import { EnforcementProjection } from '../lib/contracts/penalty.js';
import { encodeResumeState, signResumeState } from '../lib/ship-state.js';
import { pilotRequestLimit } from '../lib/pilot-requests.js';

const SESSION_TOKEN_HEADER = 'x-eotha-token';
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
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

// An Ed25519 key from a PEM file named in the environment. `kind` is 'public' or 'private'.
function readEd25519(path, kind) {
  let pem;
  try {
    pem = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`Key file ${path} could not be read (${err.code ?? err.message}).`);
  }
  // createPublicKey would quietly take a private key and derive its public half.
  const isPrivate = pem.includes('PRIVATE KEY');
  let key;
  try {
    if (isPrivate === (kind === 'private')) key = kind === 'private' ? createPrivateKey(pem) : createPublicKey(pem);
  } catch {
    key = undefined;
  }
  if (key?.asymmetricKeyType !== 'ed25519') throw new Error(`Key file ${path} is not an Ed25519 ${kind} key in PEM form.`);
  return pem;
}

async function publicJwk(pem) {
  const jwk = await exportJWK(createPublicKey(pem));
  return { ...jwk, kid: await calculateJwkThumbprint(jwk), alg: 'EdDSA', use: 'sig' };
}

async function securityPlugin(fastify, opts) {
  const keysDir = resolve(opts.keysDir ?? env.KEYS_DIR);
  const privateKey = readKey(keysDir, 'private.pem');
  const publicKey = readKey(keysDir, 'public.pem');

  // The login keys as a JWKS, so verifiers can fetch them instead of pinning a PEM: the signing key first, then the
  // others LOGIN_PUBLIC_KEY_FILES names. A kid is the key's RFC 7638 thumbprint; the signing key's is stamped into
  // every token header, and a token is accepted under whichever listed key its header names.
  const signingJwk = await publicJwk(publicKey);
  const { kid } = signingJwk;
  const verificationKeys = new Map([[kid, publicKey]]);
  const keys = [signingJwk];
  const publicKeyFiles = opts.publicKeyFiles
    ?? (env.LOGIN_PUBLIC_KEY_FILES ?? '').split(',').map((path) => path.trim()).filter(Boolean);
  for (const path of publicKeyFiles) {
    const pem = readEd25519(path, 'public');
    const jwk = await publicJwk(pem);
    if (verificationKeys.has(jwk.kid)) continue;
    verificationKeys.set(jwk.kid, pem);
    keys.push(jwk);
  }
  fastify.decorate('jwks', { keys });
  const enforcementKeyFile = opts.enforcementKeyFile ?? env.ENFORCEMENT_PRIVATE_KEY_FILE;
  const enforcementKey = enforcementKeyFile ? readEd25519(enforcementKeyFile, 'private') : privateKey;
  const audience = opts.audience ?? env.SESSION_TOKEN_AUDIENCE_ENABLED;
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
      iss: TOKEN_ISSUER,
      expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
      kid,
      ...(audience && { aud: [META_AUDIENCE, ENGINE_AUDIENCE] })
    },
    // `aud` is checked only when a token has one, so tokens without it stay good.
    verify: {
      allowedIss: TOKEN_ISSUER,
      allowedAud: META_AUDIENCE,
      requiredClaims: ['iss', 'exp']
    }
  });

  // A token of this service's own login, from claims that say what it is.
  fastify.decorate('signSession', (claims) => fastify.jwt.sign({ ...claims, token_use: SESSION_TOKEN_USE }));

  // Signs claims that already carry their own `exp`. Per-call sign options merge over the defaults, so the
  // configured `expiresIn` would replace it; pin `iat` and pass the remaining lifetime so `exp` comes out unchanged.
  fastify.decorate('signWithExpiry', ({ exp, ...claims }) => {
    const iat = Math.floor(Date.now() / 1000);
    return fastify.jwt.sign({ ...claims, token_use: SESSION_TOKEN_USE, iat }, { kid, expiresIn: Math.max(exp - iat, 1) });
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
    ]), enforcementKey);
    return { ...unsigned, signature };
  });

  // The resume fields of a `SessionAdmission`, signed with the enforcement key the RTSE already holds in its ring,
  // under its own domain. `engines` is a disabled ship's restore countdown (see encodeResumeState).
  fastify.decorate('signShipResume', (row, ids, engines) => {
    const resumeState = encodeResumeState(row, ids, engines);
    return { resumeState, resumeSignature: signResumeState(resumeState, enforcementKey) };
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

  // The claims of a session token, or a throw: signed by a listed login key, from this issuer, unexpired, for this
  // service when it names an audience, and of the session use when it names a use. Tokens signed before `token_use`
  // existed have none.
  const verifySessionToken = (token) => {
    const { kid: named } = JSON.parse(Buffer.from(token.split('.')[0], 'base64url'));
    const key = verificationKeys.get(named);
    if (!key) throw new Error('unknown signing key');
    const claims = named === kid ? fastify.jwt.verify(token) : fastify.jwt.verify(token, { key });
    if (claims.token_use !== undefined && claims.token_use !== SESSION_TOKEN_USE) throw new Error('not a session token');
    return claims;
  };

  // Verifies the request's pilot token, setting `request.user`; resolves false without a valid one. The session JWT is
  // read from `Authorization: Bearer` and, only when no Bearer is present, from `X-Eotha-Token`. Browsers behind a
  // basic-auth tunnel (the ngrok dev client) cannot use Authorization, since it overrides their cached basic-auth login.
  // Both sources get identical checks from the same verifySessionToken call.
  fastify.decorate('verifyPilotToken', async (request) => {
    try {
      const hasBearer = /^Bearer\s/i.test(request.headers.authorization ?? '');
      request.user = verifySessionToken(hasBearer ? fastify.jwt.lookupToken(request) : request.headers[SESSION_TOKEN_HEADER]);
      return true;
    } catch (err) {
      return false;
    }
  });

  // Decorator to protect specific meta endpoints. A verified pilot with too many requests already in flight is
  // answered 429 here, before any database work. A signature cannot be withdrawn, so a write also asks whether the
  // login a token names (`sid`) still exists: logout and refresh-token reuse end it, and with it the token's writes.
  // Every request, reads included, is refused once its pilot is deleted (a player reset). A write whose login exists
  // has proved that already, since a login goes with its pilot; the rest look the pilot up.
  const refuseStaleTokens = opts.refuseStaleTokens ?? env.REFUSE_STALE_TOKENS;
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
    const write = !READ_METHODS.has(request.method);
    const { sub, sid, authority_revision: revision = 0 } = request.user;
    const revoked = () => reply.code(401).send({ error: 'Unauthorized credentials', code: 'session_revoked' });
    // Dev-login tokens name no login, as tokens signed before `sid` existed did not.
    const namesLogin = write && sid !== undefined;
    if (namesLogin && !await fastify.prisma.authSession.count({ where: { id: sid, userId: sub } })) return revoked();
    // A penalty raises the pilot's authority revision; a token signed before it names the older one.
    const checkRevision = write && refuseStaleTokens;
    if (namesLogin && !checkRevision) return;
    const player = await fastify.prisma.player.findUnique({ where: { id: sub }, select: { authorityRevision: true } });
    if (!player) return revoked();
    if (checkRevision && Number(player.authorityRevision) > revision) {
      return reply.code(401).send({ error: 'Unauthorized credentials', code: 'token_stale' });
    }
  });
}

export default fp(securityPlugin);
