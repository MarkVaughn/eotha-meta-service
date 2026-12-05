import {
  COMPONENT_TYPES,
  ESSENTIAL_COMPONENTS,
  MIN_TIER,
  computeShipAttributes,
  defaultComponents,
  repairQuote
} from '../config/components.js';
import { normalizeQuality } from '../config/outfitting.js';
import { activeDoctrineIdsOf, effectIdsFor, ensureCaptain } from './captain.js';
import { activeCrewOf } from './crew.js';
import { factionsClaim } from './reputation.js';
import { activeMissionClaim } from './active-mission.js';
import { combatClaims } from './combat-orders.js';
import env from '../config/env.js';

// Inside transaction `tx`: the per-player advisory lock, held until the transaction ends.
export const lockPilot = (tx, playerId) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${playerId}))`;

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
  const existing = await tx.spaceship.findFirst({
    where: { playerId, active: true },
    orderBy: { createdAt: 'asc' },
    include: { components: true }
  });
  const ship = existing ?? await tx.spaceship.create({
    data: {
      playerId,
      callsign: user.callsign,
      components: { create: defaultComponents().map(({ type, tier, healthPct }) => ({ type, tier, healthPct })) }
    },
    include: { components: true }
  });
  // Every ship carries a harvester, free. One fitted out before there were harvesters gets its tier 1 row here (as the
  // harvester_component migration does), so it counts against the hull budget like any other component.
  if (!ship.components.some((c) => c.type === 'HARVESTER')) {
    ship.components.push(await tx.shipComponentRecord.create({ data: { spaceshipId: ship.id, type: 'HARVESTER', tier: MIN_TIER } }));
  }
  const captain = await ensureCaptain(tx, playerId, user.callsign);
  return { ...ship, captain, traits: effectIdsFor(captain, await activeDoctrineIdsOf(tx, playerId)), crew: await activeCrewOf(tx, ship.id), factions: await factionsClaim(tx, playerId) };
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
  const priced = list.map((c) => ({ ...c, ...repairQuote(c.type, c.tier, c.healthPct) }));
  return { ship_id: shipId, components: priced, ship_attributes: shipAttributes };
}

// Re-sign the caller's claims with fresh ship attributes and `factions` claim (factionsClaim, read
// under the pilot's lock) so the token RTSE verifies is current. The expiry is carried over: only a
// refresh token may extend a login. A `cargo` lease claim is never carried over (a reissued token
// would load a stale hold); only POST /game/cargo/lease adds one, through `extraClaims`.
// The optional covert `active_mission` is reconstructed from the DB on every reissue, never
// copied from the caller, so an old token cannot restore abandoned/completed mission tracking.
// `ship_id` (shipIdClaim) is read the same way, so a token minted before the pilot had a ship gains it,
// and so are `combat`, `engines_offline_until_ms` and `engines_offline_started_at_ms` (combatClaims, only with
// COMBAT_ENABLED), so the crew orders follow every change to the crew, the components or the captain, and a disabled
// ship's restore countdown every combat settlement.
export async function reissueToken(fastify, request, shipAttributes, factions, extraClaims = {}) {
  const {
    iat, iss, cargo, active_mission, ship_id, combat, engines_offline_until_ms, engines_offline_started_at_ms, ...claims
  } = request.user;
  const mission = await activeMissionClaim(fastify.prisma, request.user.sub);
  const authority = await fastify.prisma.player.findUnique({
    where: { id: request.user.sub },
    select: { authorityRevision: true }
  });
  return fastify.signWithExpiry({
    ...claims, ship_attributes: shipAttributes, factions, ...extraClaims,
    authority_revision: Number(authority?.authorityRevision ?? 0),
    ...(await shipIdClaim(fastify.prisma, request.user.sub)),
    ...(env.COMBAT_ENABLED && await combatClaims(fastify.prisma, request.user.sub)),
    ...(mission && { active_mission: mission })
  });
}

// `db` is the Prisma client or an open transaction. The `ship_id` claim of a session token: the id of the pilot's
// active ship (the `ShipLoadout.ship_id` GET /ship/loadout answers with), which the engine holds an AwayCrewManifest's
// `ship_id` against. Empty, so the token carries no such claim, for a pilot whose ship row does not exist yet: it is
// created the first time the ship is locked, and every token reissued after that carries it.
export async function shipIdClaim(db, playerId) {
  const ship = await db.spaceship.findFirst({ where: { playerId, active: true }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  return ship ? { ship_id: ship.id } : {};
}
