import { createHash } from 'node:crypto';
import env from '../../config/env.js';
import { DEV_LOGIN_EMAIL_DOMAIN, DEV_STARTING_CREDITS } from '../../config/dev.js';
import { computeShipAttributes, defaultComponents } from '../../config/components.js';
import { normalizeQuality } from '../../config/outfitting.js';
import { applyDevSeed } from '../../lib/dev-seed.js';
import { convertGuest } from '../../lib/identity.js';
import { identityClaims } from '../../lib/identity-claims.js';
import { onboardingOf } from '../../lib/onboarding.js';
import { lockActiveShip, readActiveShip, signAtRevision } from '../../lib/ship.js';
import { activeMissionClaim, heldMissionRows } from '../../lib/active-mission.js';
import { closeExpiredMissions } from '../../lib/mission-abandon.js';
import { combatClaimsFor } from '../../lib/combat-orders.js';
import { hashPassword, verifyPassword, UNUSABLE_PASSWORD_HASH } from '../../lib/password.js';
import { gatewayWsUrl } from '../../lib/gateway-url.js';
import { ACCOUNT_STARTING_CREDITS } from '../../config/auth.js';
import { DEFAULT_HARBOR } from '../../config/harbor.js';
import { ensureHarbor, spawnPointOf } from '../../lib/harbor.js';
import { RefreshError } from '../../lib/refresh-tokens.js';
import { deletePilot } from '../../lib/player-reset.js';
import { registerAttestationRoutes } from './attestation.js';
import { registerGoogleRoutes } from './google.js';
import { registerNativeSignInRoutes } from './native.js';
import { addSharedSchemas } from '../../schemas/index.js';
import {
  registerSchema, loginSchema, devLoginSchema, guestSchema, refreshSchema, logoutSchema, linkEmailSchema, resetSchema
} from './schema.js';
import { CREDIT_REASONS, changeCredits, openingLedger } from '../../lib/credits.js';

const DEV_TOKEN_TTL_SECONDS = 24 * 60 * 60;

export default async function authRoutes(fastify, opts) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  const devLoginEnabled = opts.devLogin ?? env.NODE_ENV === 'development';
  // Nothing verifies that the caller owns an address, so taking a new one (registering or linking) is a
  // development convenience only. ALLOW_UNATTESTED_SIGNIN does not turn it on.
  const unverifiedEmailEnabled = opts.unverifiedEmail ?? env.NODE_ENV === 'development';

  // Embed current ship attributes, with the captain's traits, the pilot's Legacy Doctrines, pilot quirk and the crew
  // aboard folded in, the pilot's factions claim, the identity claims (call sign, pilot, hail setting) and (with
  // COMBAT_ENABLED) the combat claims; a pilot without a ship or captain gets the default ship and its Level 1
  // starter here, so the first token already names the ship and its call sign. The claims are exactly what the RTSE
  // validates; `ttlSeconds` only overrides the default token lifetime, and `location` (where the client reports it is)
  // only places a harbor the player does not have yet. `db` is the transaction holding the pilot's lock when the claims
  // are built again because a penalty moved the authority revision (signAtRevision). `sessionId` is the login the token
  // belongs to, its `sid` claim: once that login ends, `authenticate` refuses the token on writes.
  async function signSession(player, { ttlSeconds, location, sessionId, db = prisma } = {}) {
    // Guests and Google players are created without a harbor; every session gets one, so the token
    // carries the real home harbor rather than the fallback.
    // A harbor created here also grants the spawn faction standing, before the factions claim below is read.
    if (!player.harbor) {
      const territory = opts.territory ?? fastify.territory;
      player = { ...player, harbor: await ensureHarbor(prisma, player.id, location, { territory, log: fastify.log }) };
    }
    const user = { sub: player.id, callsign: player.callsign };
    // Expired missions are closed before the ship is read, so the token carries the berths and standings they leave.
    let held = await heldMissionRows(db, player.id);
    if (await closeExpiredMissions(db, player.id, held)) held = await heldMissionRows(db, player.id);
    const ship = db === prisma ? await readActiveShip(prisma, user) : await lockActiveShip(db, user);
    const components = ship.components.length
      ? ship.components.map(({ type, tier, quality, healthPct }) => ({ type, tier, quality: normalizeQuality(quality), healthPct }))
      : defaultComponents();
    const { captain, crew } = ship;
    const shipAttributes = computeShipAttributes(components, ship.passengersAboard, ship.traits, crew);
    const mission = activeMissionClaim(player.id, held);
    const revision = Number(player.authorityRevision ?? 0);
    const claims = {
      ...(mission && { active_mission: mission }),
      sub: player.id,
      ...(sessionId && { sid: sessionId }),
      callsign: player.callsign,
      home_h3: player.harbor?.h3Index || "881f1d4887fffff",
      ship_attributes: shipAttributes,
      // The ship an AwayCrewManifest is bound to.
      ship_id: ship.id,
      factions: ship.factions,
      ...(await identityClaims(db, player.id, shipAttributes)),
      authority_revision: revision,
      // The crew orders and bonuses a fight runs on, and a disabled ship's engine restore (src/lib/combat-orders.js).
      ...(env.COMBAT_ENABLED && combatClaimsFor({ ship, crew, captain }))
    };
    return signAtRevision(db, player.id, revision, shipAttributes, (ship_attributes, wallet) => {
      // `wallet` is the `wallet_credits` claim: the balance as the token is signed (eotha-contracts 1.57.0).
      const signed = { ...claims, ...wallet, ship_attributes };
      const token = ttlSeconds
        ? fastify.signWithExpiry({ ...signed, exp: Math.floor(Date.now() / 1000) + ttlSeconds })
        : fastify.signSession(signed);
      return { token, components, shipAttributes: ship_attributes, harbor: player.harbor };
    }, async (tx) => signSession(
      await tx.player.findUnique({ where: { id: player.id }, include: { harbor: true } }),
      { ttlSeconds, sessionId, db: tx }
    ));
  }

  // The response of every login: a short-lived access token plus the refresh token that renews it.
  // `location` is the `{ latitude, longitude }` a sign-in reported, for a player without a harbor.
  async function issueSession(player, { refreshToken, sessionId }, location) {
    const { token, harbor } = await signSession(player, { location, sessionId });
    return {
      onboarding: await onboardingOf(prisma, player.id),
      token,
      refreshToken,
      expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
      gateway_ws_url: gatewayWsUrl(opts.gatewayWsUrl ?? env.GATEWAY_WS_URL),
      player: { id: player.id, callsign: player.callsign, anonymous: player.isAnonymous, spawn_point: spawnPointOf(harbor) }
    };
  }

  const clientMeta = (request) => ({ ipAddress: request.ip, userAgent: request.headers['user-agent'] });

  // Endpoint 1: Register Player
  if (unverifiedEmailEnabled) {
    fastify.post('/register', { schema: registerSchema, preHandler: fastify.requireAttestation('password') }, async (request, reply) => {
      const { email, password, callsign, latitude, longitude, h3Index } = request.body;

      const passwordHash = await hashPassword(password);

      try {
        const player = await prisma.player.create({
          data: {
            email,
            passwordHash,
            callsign,
            credits: ACCOUNT_STARTING_CREDITS,
            creditLedger: openingLedger(ACCOUNT_STARTING_CREDITS, CREDIT_REASONS.ACCOUNT_GRANT),
            accountCreditsGrantedAt: new Date(),
            harbor: {
              create: {
                latitude,
                longitude,
                h3Index
              }
            }
          },
          include: { harbor: true }
        });

        return reply.code(201).send({ id: player.id, callsign: player.callsign });
      } catch (err) {
        fastify.log.error(err);
        return reply.code(400).send({ error: 'Callsign or Email already exists.' });
      }
    });
  }

  // Endpoint 2: Standard Cryptographic Login
  fastify.post('/login', { schema: loginSchema, preHandler: fastify.requireAttestation('password') }, async (request, reply) => {
    const { email, password } = request.body;

    // Before the lookup and argon2, so a refused guess costs nothing.
    const waitSeconds = fastify.loginThrottle?.attempt(email, request.ip);
    if (waitSeconds) {
      return reply.code(429).header('retry-after', String(waitSeconds))
        .send({ error: 'Too many sign-in attempts for this account. Wait and try again.', code: 'login_delayed' });
    }

    const player = await prisma.player.findUnique({
      where: { email },
      include: { harbor: true }
    });

    const { valid, upgradedHash } = await verifyPassword(password, player?.passwordHash);
    if (!player || !valid) {
      return reply.code(401).send({ error: 'Invalid user credentials.' });
    }
    fastify.loginThrottle?.succeed(email, request.ip);

    if (upgradedHash) {
      // Guarded on the old hash so a concurrent password change is never overwritten.
      await prisma.player.updateMany({
        where: { id: player.id, passwordHash: player.passwordHash },
        data: { passwordHash: upgradedHash }
      });
    }

    return issueSession(player, await fastify.refreshTokens.start(player.id, clientMeta(request)));
  });

  // Finds the guest bound to a device, or creates one through Better Auth's anonymous flow.
  // `session` is set only for a freshly created guest, whose first Better Auth session already exists.
  async function resolveGuest(deviceHash) {
    const bound = () => prisma.guestDevice.findUnique({
      where: { deviceHash },
      include: { player: { include: { harbor: true } } }
    });
    const existing = await bound();
    // A player reset between the two reads of `bound` leaves a binding without its player.
    if (existing?.player) return { player: existing.player, created: false };

    const { token, user } = await fastify.betterAuth.api.signInAnonymous({ headers: new Headers() });
    try {
      await prisma.guestDevice.create({ data: { deviceHash, playerId: user.id } });
    } catch (err) {
      if (err.code !== 'P2002') throw err;
      // A concurrent first launch from this device won the binding; discard our duplicate guest.
      await prisma.player.delete({ where: { id: user.id } });
      return { player: (await bound()).player, created: false };
    }
    const session = await prisma.authSession.findUnique({ where: { token } });
    const { player } = await bound();
    return { player, created: true, session };
  }

  // Endpoint 2b: Guest login. Instant launch: the first call from a device creates an anonymous
  // player; later calls from the same device resume the same player.
  fastify.post('/guest', { schema: guestSchema, preHandler: fastify.requireAttestation('guest') }, async (request, reply) => {
    const deviceHash = createHash('sha256').update(request.body.deviceId).digest('hex');
    const { player, created, session } = await resolveGuest(deviceHash);
    if (!player.isAnonymous) return reply.code(409).send({ error: 'device_account_linked' });

    const login = session
      ? await fastify.refreshTokens.adopt(session)
      : await fastify.refreshTokens.start(player.id, clientMeta(request));
    const { latitude, longitude } = request.body;
    return { ...(await issueSession(player, login, { latitude, longitude })), created };
  });

  // Endpoint 2c: Exchange a refresh token for a new access token and a replacement refresh token.
  fastify.post('/refresh', { schema: refreshSchema }, async (request, reply) => {
    try {
      const login = await fastify.refreshTokens.rotate(request.body.refreshToken);
      const player = await prisma.player.findUnique({ where: { id: login.playerId }, include: { harbor: true } });
      if (!player) return reply.code(401).send({ error: 'invalid_refresh_token' });
      return issueSession(player, login);
    } catch (err) {
      if (err instanceof RefreshError) return reply.code(401).send({ error: err.code });
      throw err;
    }
  });

  // Endpoint 2d: End the login a refresh token belongs to.
  fastify.post('/logout', { schema: logoutSchema }, async (request) => {
    await fastify.refreshTokens.revoke(request.body.refreshToken);
    return { success: true };
  });

  // Endpoint 2e: Destroy the calling pilot's account. Its logins and refresh tokens go with it, so the pilot is signed
  // out everywhere, and the next sign-in with the same identity creates a new pilot. The target is the token's `sub`;
  // the request names nothing.
  fastify.post('/player/reset', { schema: resetSchema, onRequest: fastify.authenticate }, async (request) => {
    const pilotId = request.user.sub;
    await deletePilot(prisma, pilotId);
    request.log.info({ pilotId }, 'Player reset.');
    return { reset: true };
  });

  // Endpoint 2f: Link an email and password to the calling guest (development only until email verification
  // exists). The player id is unchanged, so nothing is lost, and guest-only restrictions (such as locked hull
  // upgrades) lift.
  if (unverifiedEmailEnabled) {
    fastify.post('/link/email', {
      schema: linkEmailSchema,
      onRequest: fastify.authenticate
    }, async (request, reply) => {
      const { email, password, callsign } = request.body;
      const playerId = request.user.sub;
      const passwordHash = await hashPassword(password);

      let linked;
      try {
        linked = await convertGuest(prisma, playerId, { email, passwordHash, ...(callsign && { callsign }) });
      } catch (err) {
        if (err.code === 'P2002') return reply.code(409).send({ error: 'email_or_callsign_taken' });
        throw err;
      }
      if (!linked) return reply.code(409).send({ error: 'already_linked' });

      const player = await prisma.player.findUnique({ where: { id: playerId }, include: { harbor: true } });
      const { token } = await signSession(player, { sessionId: request.user.sid });
      return {
        token,
        expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
        player: { id: player.id, callsign: player.callsign, anonymous: false }
      };
    });
  }

  // Endpoint 2g: Sign in with Google (only when GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set).
  if (fastify.googleSignIn) registerGoogleRoutes(fastify, { issueSession, clientMeta });

  // Endpoint 2h: Attestation challenges and App Attest key registration.
  registerAttestationRoutes(fastify);

  // Endpoint 2i: Sign-in with the apps' own Google and Apple ID tokens, for each configured provider.
  const providers = [...(fastify.googleSignIn ? ['google'] : []), ...(fastify.appleSignIn ? ['apple'] : [])];
  if (providers.length) registerNativeSignInRoutes(fastify, { issueSession, clientMeta, providers });

  // Endpoint 3: Dev-Login (development only). Mints a real token for a persisted pilot so the
  // dev client and the RTSE exercise the same code paths as production sessions.
  if (devLoginEnabled) {
    fastify.get('/dev-login', { schema: devLoginSchema }, async (request, reply) => {
      const { callsign = 'DevPilot', latitude = String(DEFAULT_HARBOR.latitude), longitude = String(DEFAULT_HARBOR.longitude), h3 = DEFAULT_HARBOR.h3Index } = request.query;
      const harbor = { latitude: parseFloat(latitude), longitude: parseFloat(longitude), h3Index: h3 };

      // The starting credits are granted exactly once per dev pilot: with the pilot's creation, or
      // (for a dev pilot created before the grant existed) by the guarded update below. Real
      // accounts, guests and linked accounts never match it.
      const player = await prisma.$transaction(async (tx) => {
        const now = new Date();
        const pilot = await tx.player.upsert({
          where: { callsign },
          update: { harbor: { upsert: { create: harbor, update: harbor } } },
          create: {
            email: `${encodeURIComponent(callsign)}@${DEV_LOGIN_EMAIL_DOMAIN}`,
            passwordHash: UNUSABLE_PASSWORD_HASH,
            callsign,
            credits: DEV_STARTING_CREDITS,
            creditLedger: openingLedger(DEV_STARTING_CREDITS, CREDIT_REASONS.DEV_GRANT),
            devCreditsGrantedAt: now,
            harbor: { create: harbor }
          },
          include: { harbor: true }
        });
        await changeCredits(tx, pilot.id, DEV_STARTING_CREDITS, {
          reason: CREDIT_REASONS.DEV_GRANT,
          where: {
            email: { endsWith: `@${DEV_LOGIN_EMAIL_DOMAIN}` },
            isAnonymous: false,
            devCreditsGrantedAt: null,
            credits: 0,
            spaceships: { none: { components: { some: { tier: { gt: 1 } } } } }
          },
          data: { devCreditsGrantedAt: now }
        });
        // Pilot-2 to Pilot-5 of the dev client start outfitted and with set standings (DEV_SEED_PILOTS), once.
        await applyDevSeed(tx, pilot, now);
        return pilot;
      });

      const { token, components, shipAttributes } = await signSession(player, { ttlSeconds: DEV_TOKEN_TTL_SECONDS });

      fastify.log.info(`🎯 Dev token minted for pilot ${callsign} located at H3: ${h3}`);

      return {
        token,
        gateway_ws_url: gatewayWsUrl(opts.gatewayWsUrl ?? env.GATEWAY_WS_URL),
        player: {
          id: player.id,
          callsign,
          dev: true,
          ship: {
            components,
            ship_attributes: shipAttributes
          },
          spawn_point: {
            latitude: harbor.latitude,
            longitude: harbor.longitude,
            h3_index: h3
          }
        }
      };
    });
  }
}
