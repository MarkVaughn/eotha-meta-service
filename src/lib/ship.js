import {
  COMPONENT_TYPES,
  ESSENTIAL_COMPONENTS,
  MIN_TIER,
  computeShipAttributes,
  defaultComponents,
  harvesterHealthPct,
  repairQuote
} from '../config/components.js';
import { normalizeQuality } from '../config/outfitting.js';
import { activeDoctrineIdsOf, effectIdsFor, ensureCaptain } from './captain.js';
import { activeCrewOf } from './crew.js';
import { activeLockoutIds, factionsClaim } from './reputation.js';
import { activeMissionClaim, heldMissionRows } from './active-mission.js';
import { closeExpiredMissions } from './mission-abandon.js';
import { combatClaims } from './combat-orders.js';
import { claimRegistrationTail } from './callsign.js';
import { currentLease } from './cargo.js';
import { IDENTITY_CLAIM_KEYS, identityClaims } from './identity-claims.js';
import env from '../config/env.js';
import { lockPilot } from './pilot-lock.js';

export { lockPilot };

// `db` is the Prisma client or an open transaction. The pilot's active ship row with its components, or null.
const findActiveShip = (db, playerId) =>
  db.spaceship.findFirst({ where: { playerId, active: true }, orderBy: { createdAt: 'asc' }, include: { components: true } });

const hasHarvester = (ship) => ship.components.some((c) => c.type === 'HARVESTER');

// `ship` (findActiveShip's row) with everything else lockActiveShip returns on it.
async function withPilotContext(db, playerId, ship, captain) {
  return {
    ...ship,
    captain,
    traits: effectIdsFor(captain, await activeDoctrineIdsOf(db, playerId)),
    crew: await activeCrewOf(db, ship.id),
    factions: await factionsClaim(db, playerId)
  };
}

// Inside transaction `tx`: takes the per-player advisory lock, so concurrent requests cannot
// create duplicate active ships or interleave a check with its write, and returns the pilot's
// active ship with its components, creating the default ship if there is none yet. The ship also
// carries the pilot's `captain` (created at Level 1 if there is none yet), its `traits` (the effect ids
// in force: the captain's unlocked traits, the pilot's active Legacy Doctrines and a promoted
// captain's innate class, see effectIdsFor), the active `crew` aboard and its `factions` claim as of
// the lock (factionsClaim).
export async function lockActiveShip(tx, user) {
  const playerId = user.sub;
  await lockPilot(tx, playerId);
  const ship = await findActiveShip(tx, playerId) ?? await tx.spaceship.create({
    data: {
      playerId,
      callsign: user.callsign,
      registrationTail: await claimRegistrationTail(tx),
      components: { create: defaultComponents().map(({ type, tier, healthPct }) => ({ type, tier, healthPct })) }
    },
    include: { components: true }
  });
  if (!ship.registrationTail) {
    ship.registrationTail = await claimRegistrationTail(tx);
    await tx.spaceship.update({ where: { id: ship.id }, data: { registrationTail: ship.registrationTail } });
  }
  // Every ship carries a harvester, free. One fitted out before there were harvesters gets its tier 1 row here (as the
  // harvester_component migration does), so it counts against the hull budget like any other component.
  if (!hasHarvester(ship)) {
    ship.components.push(await tx.shipComponentRecord.create({ data: { spaceshipId: ship.id, type: 'HARVESTER', tier: MIN_TIER } }));
  }
  const captain = await ensureCaptain(tx, playerId, user.callsign);
  return withPilotContext(tx, playerId, ship, captain);
}

// lockActiveShip's result for a request that only reads it: no pilot lock and no transaction, so it never holds a
// pool connection while it waits behind the pilot's writes (except to close an expired mission the crew read came
// across, after which the ship is read again). Each query sees what was last committed, so a write landing
// midway can show in part; never decide a write from this. A pilot still missing the ship, its call sign tail, its
// harvester or the captain gets them through lockActiveShip, under the lock, so they are created only once.
export async function readActiveShip(prisma, user) {
  const playerId = user.sub;
  const ship = await findActiveShip(prisma, playerId);
  const captain = ship?.registrationTail && hasHarvester(ship) ? await prisma.captain.findUnique({ where: { playerId } }) : null;
  if (!captain) return prisma.$transaction((tx) => lockActiveShip(tx, user));
  const context = await withPilotContext(prisma, playerId, ship, captain);
  if (!context.crew.some((member) => member.heldExpired)) return context;
  await closeExpiredMissions(prisma, playerId);
  return readActiveShip(prisma, user);
}

// `traits` are the effect ids in force and `crew` the active crew (lockActiveShip's `ship.traits` and
// `ship.crew`).
// Each component also carries its repair price as POST /ship/repair would charge it now (repairQuote):
// `repairCreditsPerPct` per missing healthPct point and `repairCost` to restore it to 100.
export function toLoadout(shipId, components, passengersAboard, traits = [], crew = []) {
  const list = COMPONENT_TYPES.map((type) => {
    const found = components.find((c) => c.type === type);
    const fallbackTier = ESSENTIAL_COMPONENTS.includes(type) ? MIN_TIER : 0;
    return { type, tier: found?.tier ?? fallbackTier, quality: normalizeQuality(found?.quality), healthPct: found?.healthPct ?? 100 };
  });
  const shipAttributes = computeShipAttributes(list, passengersAboard, traits, crew);
  const priced = list.map((c) => ({ ...c, ...repairQuote(c.type, c.tier, c.healthPct, traits) }));
  return { ship_id: shipId, components: priced, ship_attributes: shipAttributes };
}

// Re-sign the caller's claims with fresh ship attributes and `factions` claim (factionsClaim, read
// under the pilot's lock) so the token RTSE verifies is current. The expiry is carried over: only a
// refresh token may extend a login. A `cargo` lease claim is never carried over (a reissued token
// would load a stale hold); only a route that issues a new lease adds one, through `extraClaims`.
// The optional covert `active_mission` is reconstructed from the DB on every reissue, never
// copied from the caller, so an old token cannot restore abandoned/completed mission tracking.
// `ship_id` (shipIdClaim) is read the same way, so a token minted before the pilot had a ship gains it,
// and so are `combat`, `engines_offline_until_ms` and `engines_offline_started_at_ms` (combatClaims, only with
// COMBAT_ENABLED), so the crew orders follow every change to the crew, the components or the captain, and a disabled
// ship's restore countdown every combat settlement.
// The identity claims (identityClaims: call sign, hull tier, pilot, hail setting, M7, new pilot protection) are read
// fresh the same way.
// So is ship_attributes.harvester_health_pct, as the token is signed (signAtRevision), which also builds every claim,
// those the caller passed included, again when a penalty has moved the authority revision since. `wallet_credits` is
// read at that moment too. The lockouts of `factions` are read again here rather than taken from the caller, whose
// copy can predate a payout that garnished a fine and ended one: a token at the new authority revision must not list it.
// Expired missions are closed before the token is built (closeExpiredMissions), and then every claim is built again,
// those the caller passed included, so the token carries the berths and standings as they stand.
// A caller still inside a transaction passes it as `db`: reading through the shared client there would need a second
// pool connection while the first is held.
export async function reissueToken(fastify, request, shipAttributes, factions, extraClaims = {}, db = fastify.prisma) {
  const {
    iat, iss, aud, cargo, active_mission, ship_id, combat, engines_offline_until_ms, engines_offline_started_at_ms,
    wallet_credits, ...carried
  } = request.user;
  const claims = Object.fromEntries(Object.entries(carried).filter(([key]) => !IDENTITY_CLAIM_KEYS.includes(key)));
  const rebuild = async (tx) => {
    const ship = await lockActiveShip(tx, request.user);
    const lease = extraClaims.cargo && await currentLease(tx, request.user.sub);
    return reissueToken(fastify, request,
      toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew).ship_attributes,
      ship.factions, lease ? { ...extraClaims, cargo: { lease_id: lease.id, lots: lease.lots } } : extraClaims, tx);
  };
  const held = await heldMissionRows(db, request.user.sub);
  if (await closeExpiredMissions(db, request.user.sub, held)) return db.$transaction ? db.$transaction(rebuild) : rebuild(db);
  const revision = await authorityRevisionOf(db, request.user.sub);
  const mission = activeMissionClaim(request.user.sub, held);
  const signed = {
    ...claims,
    factions: { ...factions, active_lockouts: await activeLockoutIds(db, request.user.sub) }, ...extraClaims,
    authority_revision: revision,
    ...(await shipIdClaim(db, request.user.sub)),
    ...(await identityClaims(db, request.user.sub, shipAttributes)),
    ...(env.COMBAT_ENABLED && await combatClaims(db, request.user.sub)),
    ...(mission && { active_mission: mission })
  };
  return signAtRevision(db, request.user.sub, revision, shipAttributes,
    (ship_attributes, wallet) => fastify.signWithExpiry({ ...signed, ...wallet, ship_attributes }),
    rebuild);
}

const authorityRevisionOf = async (db, playerId) =>
  Number((await db.player.findUnique({ where: { id: playerId }, select: { authorityRevision: true } }))?.authorityRevision ?? 0);

// Under the pilot's lock: `sign(shipAttributes, wallet)`, with harvester_health_pct read as it is signed, or
// `rebuild(tx)` when the authority revision is no longer the `revision` the claims were built at. settleHarvesterWear
// holds the lock into the second it names as not-before, so no token from that second on carries the health from before
// the wear. `wallet` is the `wallet_credits` claim (eotha-contracts 1.57.0) to spread into the token: the pilot's
// balance in whole credits as the token is signed, which the engine caps a pirate's ransom demand by. Every session
// token is signed here, so every one carries it. `db` is the Prisma client or an open transaction.
export async function signAtRevision(db, playerId, revision, shipAttributes, sign, rebuild) {
  const signLocked = async (tx) => {
    await lockPilot(tx, playerId);
    const player = await tx.player.findUnique({ where: { id: playerId }, select: { authorityRevision: true, credits: true } });
    if (Number(player?.authorityRevision ?? 0) !== revision) return rebuild(tx);
    const harvester = await tx.shipComponentRecord.findFirst({
      where: { type: 'HARVESTER', spaceship: { playerId, active: true } },
      orderBy: { spaceship: { createdAt: 'asc' } },
      select: { healthPct: true }
    });
    return sign(
      { ...shipAttributes, harvester_health_pct: harvesterHealthPct(harvester?.healthPct) },
      { wallet_credits: Math.max(0, player?.credits ?? 0) }
    );
  };
  return db.$transaction ? db.$transaction(signLocked) : signLocked(db);
}

// `db` is the Prisma client or an open transaction. The `ship_id` claim of a session token: the id of the pilot's
// active ship (the `ShipLoadout.ship_id` GET /ship/loadout answers with), which the engine holds an AwayCrewManifest's
// `ship_id` against. Empty, so the token carries no such claim, for a pilot whose ship row does not exist yet: it is
// created the first time the ship is locked (every login does), and every token reissued after that carries it.
export async function shipIdClaim(db, playerId) {
  const ship = await db.spaceship.findFirst({ where: { playerId, active: true }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  return ship ? { ship_id: ship.id } : {};
}
