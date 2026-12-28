import {
  FACTION_IDS,
  FLYING_COLORS_MIN_REP,
  NON_PARAGON_CAP_WHEN_PARAGON_ACTIVE,
  PARAGON_THRESHOLD,
  boundedStanding,
  clampStandingsWithCaps,
  isFactionId
} from '../config/factions.js';
import { INDEPENDENT_FACTION_ID } from '../config/missions.js';
import { CREW_PERK, QUIRKS, crewOvertReputationBonus, crewPerk, withCaptain } from '../config/crew.js';
import { SKILL_TERMS, quirkCredits } from '../config/pilot-quirks.js';

// What a ReputationLedger row's `reason` records.
export const LEDGER_REASONS = Object.freeze({
  MISSION_COMPLETED: 'MISSION_COMPLETED',
  COMPLETE_COVERT_CLEAN: 'COMPLETE_COVERT_CLEAN',
  COMPLETE_COVERT_DETECTED: 'COMPLETE_COVERT_DETECTED',
  MISSION_ABANDONED: 'MISSION_ABANDONED',
  HOSTAGE_DISEMBARKED: 'HOSTAGE_DISEMBARKED',
  COMPLETE_BRIBED: 'COMPLETE_BRIBED',
  CUSTOMS_CAUGHT: 'CUSTOMS_CAUGHT',
  RENOUNCE_PARAGON: 'RENOUNCE_PARAGON',
  DOMESTIC_ORE_SALE: 'DOMESTIC_ORE_SALE',
  MINING_VIOLATION: 'MINING_VIOLATION',
  EXPEDITION_SETTLED: 'EXPEDITION_SETTLED',
  COMBAT_SETTLED: 'COMBAT_SETTLED',
  COMBAT_PRIVATEERING: 'COMBAT_PRIVATEERING',
  PATROL_PENALTY: 'PATROL_PENALTY',
  NPC_RESCUE: 'NPC_RESCUE',
  DEV_SEED: 'DEV_SEED',
  SPAWN_TERRITORY: 'SPAWN_TERRITORY',
  ONBOARDING_STANCE: 'ONBOARDING_STANCE'
});

// Whether `factionId` is a sponsor a mission's standing goes to: one of the three factions or INDEPENDENT_FACTION_ID.
export const isMissionSponsor = (factionId) => isFactionId(factionId) || factionId === INDEPENDENT_FACTION_ID;

// The faction a mission's reputation goes to: its signed sponsor, or null for a mission tied to no faction. An empty
// id and any id that is not a sponsor (the engine's placeholder `faction-<security>` on charting, convoy escort and
// civilian hidden missions) name none, so such a mission gains or loses no standing with anyone.
export const missionFaction = (offer) => (isMissionSponsor(offer.faction_id) ? offer.faction_id : null);

// The share a gain with `factionId` is raised by the LOYALISTs of `crew`: the best `homeReputationBonus`
// among the working members whose home faction it is (it does not stack).
const loyalistReputationBonus = (crew, factionId) =>
  Math.max(0, ...crew.filter((member) => member.morale > 0 && !member.detained && member.homeFactionId === factionId)
    .map((member) => QUIRKS[member.quirkId]?.homeReputationBonus ?? 0));

// `delta` of a mission for `factionId` as the active `crew` change it: a gain is raised by a Diplomat's
// reputation bonus and by a LOYALIST of that faction and, on a mission that is not `covert`, raised by a
// By-the-Book member and cut by a Discreet one (crewOvertReputationBonus). The shares are summed. A loss is never changed.
// A promoted captain among `traits` holds its LOYALIST, By-the-Book or Discreet quirk as a member does (withCaptain);
// the Diplomat's bonus is the crew's alone.
export const withCrewReputationBonus = (delta, crew, factionId, { covert = false, traits = [] } = {}) => {
  if (!(delta > 0)) return delta;
  const holders = withCaptain(crew, traits);
  const share = crewPerk(crew, CREW_PERK.REPUTATION_GAIN_BONUS) + loyalistReputationBonus(holders, factionId)
    + (covert ? 0 : crewOvertReputationBonus(holders));
  return Math.round(Math.round(delta * (1 + share) * 1e6) / 1e6);
};

// A gain `delta` as the pilot quirk and captain skill among `traits` raise it. A loss is never raised.
export const withQuirkReputationBonus = (delta, traits) => (delta > 0 ? quirkCredits(delta, traits, 'repGainMult') : delta);

// The harm `delta` (negative) a mission does to its rival faction as the active `crew` soften it: a
// Diplomat's reduction takes a share off (never past none).
export const withCrewRivalHarmCut = (delta, crew) =>
  delta < 0 ? Math.round(delta * (1 - Math.min(1, crewPerk(crew, CREW_PERK.RIVAL_HARM_REDUCTION)))) : delta;

// The harm `delta` (negative) done to a mission's rival faction as the captain skill among `traits` softens it, on top
// of the crew's cut (withCrewRivalHarmCut). A gain is never touched.
export const withSkillRivalHarmCut = (delta, traits) => (delta < 0 ? quirkCredits(delta, traits, 'rivalLossMult') : delta);

// A gain `delta` as the captain skills among `traits` alone raise it, for a settlement no pilot quirk acts on.
export const withSkillReputationBonus = (delta, traits) =>
  withQuirkReputationBonus(delta, traits.filter((id) => Object.hasOwn(SKILL_TERMS, id)));

const DELTA_COLUMNS = { alpha: 'alphaDelta', beta: 'betaDelta', gamma: 'gammaDelta' };

// The pilot's standings with the three factions, `{ alpha, beta, gamma }`, a missing row being 0.
async function factionStandings(db, playerId) {
  const rows = await db.playerReputation.findMany({ where: { playerId, factionId: { in: FACTION_IDS } } });
  const standings = Object.fromEntries(FACTION_IDS.map((id) => [id, 0]));
  for (const row of rows) standings[row.factionId] = row.standing;
  return standings;
}

const upsertStanding = (tx, playerId, factionId, standing) => {
  const where = { playerId_factionId: { playerId, factionId } };
  return tx.playerReputation.upsert({ where, update: { standing }, create: { playerId, factionId, standing } });
};

// Inside `tx`, holding the pilot's lock: writes `change(previous)` as the pilot's three standings
// after clampStandingsWithCaps, appends what changed to the ledger with `entry` (`reason`,
// `missionId`, `factionId`), and stops flying colors whose standing fell below FLYING_COLORS_MIN_REP.
// Returns the standings written.
async function rewriteFactionStandings(tx, playerId, change, entry) {
  const previous = await factionStandings(tx, playerId);
  const wanted = change(previous);
  const next = clampStandingsWithCaps(wanted.alpha, wanted.beta, wanted.gamma, previous);
  const changed = FACTION_IDS.filter((id) => next[id] !== previous[id]);
  if (!changed.length) return next;
  for (const id of changed) await upsertStanding(tx, playerId, id, next[id]);
  const deltas = Object.fromEntries(changed.map((id) => [DELTA_COLUMNS[id], next[id] - previous[id]]));
  await tx.reputationLedger.create({
    data: { playerId, ...entry, factionDelta: entry.factionId ? next[entry.factionId] - previous[entry.factionId] : 0, ...deltas }
  });
  const player = await tx.player.findUnique({ where: { id: playerId }, select: { activeColorsFactionId: true } });
  const colors = player?.activeColorsFactionId;
  if (colors && next[colors] < FLYING_COLORS_MIN_REP) {
    await tx.player.update({ where: { id: playerId }, data: { activeColorsFactionId: null } });
  }
  return next;
}

// Adds `delta` to the pilot's standing with `factionId` and returns the new standing. A standing
// with one of FACTION_IDS goes through clampStandingsWithCaps with the other two, which it may cap;
// any other is only bounded. Every change is appended to the ReputationLedger with `reason` and
// `missionId` (and the `bribePaidCredits` of a bribed completion, when there is one). `tx` is an open
// transaction holding the pilot's lock (lockActiveShip), which
// serialises this read-modify-write with every other one of the pilot's.
export async function adjustReputation(tx, playerId, factionId, delta, { reason, missionId = null, bribePaidCredits = 0 } = {}) {
  const entry = { reason, missionId, factionId, ...(bribePaidCredits > 0 && { bribePaidCredits }) };
  if (isFactionId(factionId)) {
    if (delta === 0) return (await factionStandings(tx, playerId))[factionId];
    const next = await rewriteFactionStandings(tx, playerId, (s) => ({ ...s, [factionId]: s[factionId] + delta }), entry);
    return next[factionId];
  }
  const where = { playerId_factionId: { playerId, factionId } };
  const current = (await tx.playerReputation.findUnique({ where }))?.standing ?? 0;
  if (delta === 0) return current;
  const standing = boundedStanding(current + delta);
  await upsertStanding(tx, playerId, factionId, standing);
  if (standing !== current) await tx.reputationLedger.create({ data: { ...entry, playerId, factionDelta: standing - current } });
  return standing;
}

// Inside `tx`, holding the pilot's lock: sets the pilot's standings with the three factions to `standings`
// (`{ alpha, beta, gamma }`, a missing one kept) through clampStandingsWithCaps, ledgered under `reason` with no
// primary faction. Returns the standings written. Only the development seed (src/lib/dev-seed.js) sets them outright.
export async function setFactionStandings(tx, playerId, standings, { reason }) {
  return rewriteFactionStandings(tx, playerId, (previous) => ({ ...previous, ...standings }), { reason, missionId: null, factionId: null });
}

// Adds `gains` (`{ alpha?, beta?, gamma? }`, see spawnStandingGains) to the pilot's standings with the three factions
// through clampStandingsWithCaps, ledgered as SPAWN_TERRITORY with `factionId` (the faction controlling the spawn
// cell, or null) as its primary faction, in a transaction of its own holding the pilot's lock. Only a new player's
// harbor (src/lib/harbor.js) grants them, once. Returns the standings written.
export async function grantSpawnStandings(prisma, playerId, gains, { factionId = null } = {}) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${playerId}))`;
    return rewriteFactionStandings(tx, playerId, (previous) => Object.fromEntries(
      FACTION_IDS.map((id) => [id, previous[id] + (gains[id] ?? 0)])
    ), { reason: LEDGER_REASONS.SPAWN_TERRITORY, missionId: null, factionId });
  });
}

// A completion can change sponsor and rival together. Apply both before the faction caps so
// rival harm that frees a cap in this same event does not prematurely truncate sponsor gains.
// The ledger records the combined capped deltas with the sponsor as its primary faction. A null sponsor (missionFaction
// of a mission tied to no faction) moves no standing of its own.
export async function adjustMissionReputation(tx, playerId, factionId, sponsorDelta, opposedFactionId, opposedDelta, entry) {
  if (isFactionId(factionId) && isFactionId(opposedFactionId) && opposedDelta !== 0) {
    return rewriteFactionStandings(tx, playerId, (previous) => {
      const next = { ...previous };
      next[factionId] += sponsorDelta;
      next[opposedFactionId] += opposedDelta;
      return next;
    }, { ...entry, factionId });
  }
  if (factionId) await adjustReputation(tx, playerId, factionId, sponsorDelta, entry);
  if (opposedFactionId && opposedDelta !== 0) {
    await adjustReputation(tx, playerId, opposedFactionId, opposedDelta, entry);
  }
}

// Inside `tx`, holding the pilot's lock: lowers the pilot's Paragon standing with `factionId` to
// NON_PARAGON_CAP_WHEN_PARAGON_ACTIVE, freeing another faction to reach Paragon. Returns
// `{ renounced: <new standing> }`, or `{ current }` when the pilot is not that faction's Paragon.
export async function renounceParagon(tx, playerId, factionId) {
  const current = (await factionStandings(tx, playerId))[factionId];
  if (current < PARAGON_THRESHOLD) return { current };
  const next = await rewriteFactionStandings(
    tx,
    playerId,
    (s) => ({ ...s, [factionId]: NON_PARAGON_CAP_WHEN_PARAGON_ACTIVE }),
    { reason: LEDGER_REASONS.RENOUNCE_PARAGON, missionId: null, factionId }
  );
  return { renounced: next[factionId] };
}

// `db` is the Prisma client or an open transaction. The pilot's standings as `{ [factionId]: standing }`;
// a faction with no row is neutral and left out.
export async function standingsOf(db, playerId) {
  const rows = await db.playerReputation.findMany({ where: { playerId }, orderBy: { factionId: 'asc' } });
  return Object.fromEntries(rows.map((row) => [row.factionId, row.standing]));
}

// `db` is the Prisma client or an open transaction. The token's `factions` claim: the pilot's standings with the
// three factions and the faction whose colors it flies (or null), plus what the engine enforces without asking us:
// - `mining_permits`: the unexpired mining permits, `{ [system_h3]: expires_at_ms }`;
// - `active_lockouts`: the stations whose lockout of the pilot (a customs capture's or a combat crime's) still runs, as lowercase station ids;
// - `customs_flagged_until_ms` and `customs_flagged_faction_id`: while a mining violation or a combat crime has the
//   transponder flagged, when the flag ends (else 0) and the faction whose docks inspect the pilot for certain; the
//   faction is left out when two factions' citations overlap, which the engine reads as every faction.
// All three are read as of `nowMs`; the permits carry their own expiry and the flag its end, so a token outlives
// them harmlessly, but a lockout that ends first stays listed until the token is next reissued.
export async function factionsClaim(db, playerId, nowMs = Date.now()) {
  const now = new Date(nowMs);
  const standings = await factionStandings(db, playerId);
  const player = await db.player.findUnique({
    where: { id: playerId },
    select: { activeColorsFactionId: true, customsFlaggedFactionId: true, customsFlaggedUntil: true }
  });
  const permits = await db.systemMiningPermit.findMany({ where: { playerId, expiresAt: { gt: now } }, orderBy: { systemH3: 'asc' } });
  const flagged = player?.customsFlaggedUntil?.getTime() > nowMs;
  return {
    ...standings,
    active_colors: player?.activeColorsFactionId ?? null,
    mining_permits: Object.fromEntries(permits.map((permit) => [permit.systemH3, permit.expiresAt.getTime()])),
    active_lockouts: await activeLockoutIds(db, playerId, nowMs),
    customs_flagged_until_ms: flagged ? player.customsFlaggedUntil.getTime() : 0,
    ...(flagged && player.customsFlaggedFactionId && { customs_flagged_faction_id: player.customsFlaggedFactionId })
  };
}

/** `db` is the Prisma client or an open transaction. The `active_lockouts` of the factions claim as of `nowMs`. */
export async function activeLockoutIds(db, playerId, nowMs = Date.now()) {
  const lockouts = await db.stationLockout.findMany({
    where: { playerId, until: { gt: new Date(nowMs) } }, orderBy: { stationId: 'asc' }, select: { stationId: true }
  });
  return lockouts.map((lockout) => lockout.stationId);
}
