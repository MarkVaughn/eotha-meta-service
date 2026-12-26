// The hiring board of a station: the candidates it offers in each 30-minute window, and what stops a
// pilot hiring each. A board is a pure function of the station and the window, so every pilot sees the
// same people and refreshing cannot reroll them; only the availability is the pilot's own.
import { createHash } from 'node:crypto';
import {
  AVERAGE_CREW_LUCK,
  CREW_BOARD_OFFER_COUNT,
  CREW_BOARD_PROFILE,
  CREW_BOARD_WINDOW_MS,
  CREW_CLASS_IDS,
  CREW_LOYALTY_ALPHA_ORIGIN,
  CREW_LOYALTY_BETA_ORIGIN,
  CREW_LOYALTY_GAMMA_ORIGIN,
  CREW_LOYALTY_INDEPENDENT_ORIGIN,
  CREW_LUCK_DEVIATION,
  CREW_REP_REQ_SCORE,
  CREW_WAGE_SHARE_BP,
  GUILD_YARD_CLASS_WEIGHTS,
  GUILD_YARD_HUB_CLASS_WEIGHTS,
  GUILD_YARD_HUB_RANK_WEIGHTS,
  GUILD_YARD_SPECIALIST_CLASSES,
  GUILD_YARD_SPECIALIST_RANK_WEIGHTS,
  HOME_FACTION_WEIGHTS,
  HUB_RANK_WEIGHTS,
  HUB_SLOT_INDEX,
  INDEPENDENT_STATION_REP_REQ_SCORE,
  INDEPENDENT_STATION_STANDING,
  QUIRKS,
  QUIRK_IDS,
  STANDARD_RANK_WEIGHTS,
  classEffectsView,
  effectiveWageShareBp,
  quirkView,
  signingBonusCredits
} from '../config/crew.js';
import { ARRIVAL_ROOM_ID, CREW_ROOM_SOFT_CAP, CREW_ROOM_WEIGHTS, STATION_ROOM_IDS, placementContext } from '../config/crew-placement.js';
import { UNAVAILABLE, boardingReasons } from './crew.js';
import { quirkSum } from '../config/pilot-quirks.js';
import { DockableKind } from './contracts/penalty/eotha/common/v1/sector.js';

const FIRST_NAMES = [
  'Kaelen', 'Talia', 'Orin', 'Mira', 'Dax', 'Seren', 'Joss', 'Ilya', 'Nadia', 'Teodor', 'Vesna', 'Rook',
  'Anselm', 'Yara', 'Corin', 'Leda', 'Bram', 'Sunniva', 'Kito', 'Odalys', 'Piers', 'Zofia', 'Halden', 'Imara'
];
const LAST_NAMES = [
  'Vance', 'Orlov', 'Marsh', 'Okafor', 'Reyes', 'Lindqvist', 'Tanaka', 'Brandt', 'Achterberg', 'Voss',
  'Calloway', 'Dunmore', 'Esposito', 'Farrow', 'Grieve', 'Halloran', 'Ibarra', 'Jovanovic', 'Kessler',
  'Lacroix', 'Mbeki', 'Novak', 'Ostrander', 'Pryce'
];

const REP_TIER_LABEL = Object.freeze({ NOVICE: 'Unfriendly', ADEPT: 'Neutral', MASTER: 'Trusted' });

/** The window `nowMs` falls in: its index and the times it opens and expires. */
export function crewBoardWindow(nowMs) {
  const index = Math.floor(nowMs / CREW_BOARD_WINDOW_MS);
  return { index, startsAtMs: index * CREW_BOARD_WINDOW_MS, expiresAtMs: (index + 1) * CREW_BOARD_WINDOW_MS };
}

// SHA256("crew_board_v1" || stationId || window_30m || slotIndex): the tag, the station id as text,
// the window index as a big-endian u64 and the slot as one byte.
export function candidateSeed(stationId, windowIndex, slotIndex) {
  const window = Buffer.alloc(8);
  window.writeBigUInt64BE(BigInt(windowIndex));
  return createHash('sha256')
    .update('crew_board_v1')
    .update(stationId)
    .update(window)
    .update(Buffer.from([slotIndex]))
    .digest();
}

// A number below `n` drawn from `seed` for the named facet of a candidate, independent of the others.
const roll = (seed, facet, n) => createHash('sha256').update(seed).update(facet).digest().readUInt32BE(0) % n;

// The entry of `table` (`[value, weight]` pairs whose weights sum to `total`) a roll below `total` lands on.
function pick(seed, facet, table, total = 1000) {
  let point = roll(seed, facet, total);
  for (const [value, weight] of table) {
    if (point < weight) return value;
    point -= weight;
  }
  return table[table.length - 1][0];
}

const QUIRK_TABLE = QUIRK_IDS.map((id) => [id, QUIRKS[id].weight]);

// A number in the inclusive range `[lo, hi]` drawn from `seed` for the named facet.
const rollIn = (seed, facet, [lo, hi]) => lo + roll(seed, facet, hi - lo + 1);

/**
 * The loyalty `{ alpha, beta, gamma }` of a candidate offered at a station governed by `stationFactionId`
 * (`''` or `independent` for a Free Port): each facet rolled in the range of that origin
 * (CREW_LOYALTY_*_ORIGIN). Pure in `seed` and the faction, so every pilot sees the same candidate and a
 * refresh cannot reroll it. An unknown faction id is read as a Free Port.
 */
export function rollLoyalty(seed, stationFactionId = '') {
  const origin = Object.hasOwn(CREW_LOYALTY_ALPHA_ORIGIN, stationFactionId) ? stationFactionId : null;
  if (origin) {
    return {
      alpha: rollIn(seed, 'loyalty_alpha', CREW_LOYALTY_ALPHA_ORIGIN[origin]),
      beta: rollIn(seed, 'loyalty_beta', CREW_LOYALTY_BETA_ORIGIN[origin]),
      gamma: rollIn(seed, 'loyalty_gamma', CREW_LOYALTY_GAMMA_ORIGIN[origin])
    };
  }
  // Free Port: alpha, then beta in what keeps |alpha + beta - 100| within the slack.
  const { alphaBeta, sumSlack, gamma } = CREW_LOYALTY_INDEPENDENT_ORIGIN;
  const alpha = rollIn(seed, 'loyalty_alpha', alphaBeta);
  const beta = rollIn(seed, 'loyalty_beta', [Math.max(alphaBeta[0], 100 - sumSlack - alpha), Math.min(alphaBeta[1], 100 + sumSlack - alpha)]);
  return { alpha, beta, gamma: rollIn(seed, 'loyalty_gamma', gamma) };
}

/**
 * The base luck of a candidate: AVERAGE_CREW_LUCK moved up by one draw of 0..CREW_LUCK_DEVIATION and down by
 * another, so it lies within CREW_LUCK_DEVIATION of the average and most candidates sit close to it. Pure in
 * `seed`, like the rest of the candidate.
 */
export const rollLuck = (seed) =>
  AVERAGE_CREW_LUCK + roll(seed, 'luck_up', CREW_LUCK_DEVIATION + 1) - roll(seed, 'luck_down', CREW_LUCK_DEVIATION + 1);

/**
 * The kind of hiring board (CREW_BOARD_PROFILE) the dock a verified docked `receipt` vouches for offers: GUILD_YARD at the
 * mercenary guild's shipyard, the dock whose receipt signs `DOCKABLE_KIND_SHIPYARD`, and STANDARD everywhere else. It
 * follows the signed kind, a fixed property of the station, so a station's board and its hires always agree.
 */
export const crewBoardProfile = (receipt) => (receipt?.dockableKind === DockableKind.DOCKABLE_KIND_SHIPYARD
  ? CREW_BOARD_PROFILE.GUILD_YARD
  : CREW_BOARD_PROFILE.STANDARD);

// The class and rank of the candidate seeded by `seed` in `slotIndex` of a board of kind `boardProfile`. The STANDARD
// board draws them as it always has (class uniform), so no existing board changes; an unknown kind is STANDARD.
function classAndRank(seed, slotIndex, boardProfile) {
  const hub = slotIndex === HUB_SLOT_INDEX;
  if (boardProfile !== CREW_BOARD_PROFILE.GUILD_YARD) {
    return { crewClass: CREW_CLASS_IDS[roll(seed, 'class', CREW_CLASS_IDS.length)], rank: pick(seed, 'rank', hub ? HUB_RANK_WEIGHTS : STANDARD_RANK_WEIGHTS) };
  }
  if (hub) return { crewClass: pick(seed, 'class', GUILD_YARD_HUB_CLASS_WEIGHTS), rank: pick(seed, 'rank', GUILD_YARD_HUB_RANK_WEIGHTS) };
  const crewClass = pick(seed, 'class', GUILD_YARD_CLASS_WEIGHTS);
  const ranks = GUILD_YARD_SPECIALIST_CLASSES.includes(crewClass) ? GUILD_YARD_SPECIALIST_RANK_WEIGHTS : STANDARD_RANK_WEIGHTS;
  return { crewClass, rank: pick(seed, 'rank', ranks) };
}

/**
 * The candidate of `slotIndex` on `stationId`'s board in the window `windowIndex`, at a station governed
 * by `stationFactionId` (the faction its docked receipt signs, `''` when independent), which seeds the
 * candidate's loyalty, and offering a board of kind `boardProfile` (see `crewBoardProfile`), which sets the odds of
 * the candidate's class and rank. The engine derives that faction from the station's system cell and signs the dock's
 * kind, so both are fixed properties of the station: the candidate is the same on every board and on the hire.
 */
export function generateCandidate(stationId, windowIndex, slotIndex, stationFactionId = '', boardProfile = CREW_BOARD_PROFILE.STANDARD) {
  const seed = candidateSeed(stationId, windowIndex, slotIndex);
  return {
    slotIndex,
    candidateId: `cand-${slotIndex}-${seed.toString('hex').slice(0, 8)}`,
    name: `${FIRST_NAMES[roll(seed, 'first', FIRST_NAMES.length)]} ${LAST_NAMES[roll(seed, 'last', LAST_NAMES.length)]}`,
    ...classAndRank(seed, slotIndex, boardProfile),
    homeFactionId: pick(seed, 'faction', HOME_FACTION_WEIGHTS),
    quirkId: pick(seed, 'quirk', QUIRK_TABLE),
    loyalty: rollLoyalty(seed, stationFactionId),
    luck: rollLuck(seed)
  };
}

/**
 * `stationId`'s candidates (of a station governed by `stationFactionId`, offering a board of kind `boardProfile`) in the
 * window `nowMs` falls in, and that window.
 */
export function generateCrewBoard(stationId, nowMs, stationFactionId = '', boardProfile = CREW_BOARD_PROFILE.STANDARD) {
  const window = crewBoardWindow(nowMs);
  const candidates = Array.from({ length: CREW_BOARD_OFFER_COUNT }, (_, slot) => generateCandidate(stationId, window.index, slot, stationFactionId, boardProfile));
  return { window, candidates };
}

// --- Placement: where on the station each candidate stands (presentation only) ---------------------------

/**
 * The room ids of the dock, from the `stationRooms` its verified docked receipt signs (LocationType numbers), in
 * LocationType order. A number this service does not know is ignored, as the contract asks. The docking concourse is
 * always included: every dock has one, and it is where everyone stands when the receipt names no room (an empty list).
 */
export function stationRoomIds(stationRooms = []) {
  const present = new Set([ARRIVAL_ROOM_ID]);
  for (const room of stationRooms) {
    if (Number.isInteger(room) && room >= 1 && room <= STATION_ROOM_IDS.length) present.add(STATION_ROOM_IDS[room - 1]);
  }
  return STATION_ROOM_IDS.filter((id) => present.has(id));
}

// SHA256(candidateSeed || tag): a seed of its own for each placement facet, so placement never moves a roll the
// candidate itself is made of.
const facetSeed = (candidateSeed_, tag) => createHash('sha256').update(candidateSeed_).update(tag).digest();

/**
 * Where each of `candidates` (a board of `stationId` in the window `windowIndex`, in slot order) stands on a dock with
 * the rooms `roomIds` (see `stationRoomIds`): `{ locationId, placementContext, joinReasonSeed }` per candidate, in the
 * same order. Each candidate draws a room by its class's weights over the rooms present, from
 * SHA256(candidateSeed || "location_placement_v1"); a room already holding CREW_ROOM_SOFT_CAP earlier candidates is
 * left out of the draw while a room it has a weight for still has space, otherwise the candidate goes to the
 * least-crowded room (its likeliest, then the first, on a tie). Pure in the station, the window and the rooms, and
 * placed over the whole board, so every pilot sees each candidate in the same room whoever they have hired.
 * `joinReasonSeed` is SHA256(candidateSeed || "join_reason_v1") as hex, a stable seed for why the candidate wants to
 * join.
 */
export function placeCrewBoard(stationId, windowIndex, candidates, roomIds) {
  const crowd = new Map(roomIds.map((id) => [id, 0]));
  return candidates.map((candidate) => {
    const seed = candidateSeed(stationId, windowIndex, candidate.slotIndex);
    const weights = CREW_ROOM_WEIGHTS[candidate.crewClass] ?? {};
    const open = roomIds.filter((id) => (weights[id] ?? 0) > 0 && crowd.get(id) < CREW_ROOM_SOFT_CAP);
    let locationId;
    if (open.length > 0) {
      locationId = pick(facetSeed(seed, 'location_placement_v1'), 'room', open.map((id) => [id, weights[id]]), open.reduce((sum, id) => sum + weights[id], 0));
    } else {
      locationId = [...roomIds].sort((a, b) => crowd.get(a) - crowd.get(b) || (weights[b] ?? 0) - (weights[a] ?? 0))[0];
    }
    crowd.set(locationId, crowd.get(locationId) + 1);
    return {
      locationId,
      placementContext: placementContext(locationId, candidate.crewClass, candidate.rank),
      joinReasonSeed: facetSeed(seed, 'join_reason_v1').toString('hex')
    };
  });
}

/**
 * Every reason `candidate` cannot be hired right now, as `{ code, label, ...details }`, in the order
 * the board lists them. `ctx` is the pilot's side: `{ ship, credits, standings, stationFactionId }`,
 * where `ship` is lockActiveShip's result (components, passengersAboard, traits, active crew), `lowSecDock` whether the
 * docked receipt signs a low or null security dock,
 * `standings` maps faction ids to standings and `stationFactionId` is the faction governing the station,
 * as its verified docked receipt signs it (`''` for an independent station). The candidate's rank is
 * judged against the pilot's standing with that faction, whatever the candidate's own home faction. A captain with
 * `lowSecMasterHires` (C6_SHADOW_BROKER) hires a Master at a low or null security dock whatever that standing.
 */
export function unavailableReasons(candidate, { ship, credits, standings, stationFactionId, lowSecDock = false }) {
  const bonus = signingBonusCredits(candidate.rank, candidate.quirkId, ship.traits);
  const independent = !stationFactionId;
  const required = (independent ? INDEPENDENT_STATION_REP_REQ_SCORE : CREW_REP_REQ_SCORE)[candidate.rank];
  const standing = independent ? INDEPENDENT_STATION_STANDING : standings[stationFactionId] ?? 0;
  const reasons = [];
  const waived = lowSecDock && candidate.rank === 'MASTER' && quirkSum(ship.traits, 'lowSecMasterHires') > 0;
  if (standing < required && !waived) {
    reasons.push({
      code: UNAVAILABLE.INSUFFICIENT_FACTION_REP,
      label: `Requires ${REP_TIER_LABEL[candidate.rank]} (${required}) standing with ${stationFactionId} (current: ${standing})`,
      factionId: stationFactionId,
      requiredScore: required,
      currentScore: standing
    });
  }
  if (credits < bonus) {
    reasons.push({
      code: UNAVAILABLE.INSUFFICIENT_CREDITS,
      label: `Requires ${bonus} cr signing bonus (have: ${credits} cr)`,
      requiredCredits: bonus,
      currentCredits: credits
    });
  }
  return [...reasons, ...boardingReasons(ship, candidate.crewClass)];
}

/**
 * The card the board shows for `candidate`: the person, the quirk in full, the terms, whether the pilot can hire and,
 * when `placement` (a `placeCrewBoard` entry) is given, where on the station the candidate stands.
 */
export function candidateView(candidate, ctx, placement) {
  const reasons = unavailableReasons(candidate, ctx);
  const baseWageShareBp = CREW_WAGE_SHARE_BP[candidate.rank];
  return {
    slotIndex: candidate.slotIndex,
    candidateId: candidate.candidateId,
    ...(placement && {
      locationId: placement.locationId,
      placementContext: placement.placementContext,
      joinReasonSeed: placement.joinReasonSeed
    }),
    name: candidate.name,
    crewClass: candidate.crewClass,
    rank: candidate.rank,
    homeFactionId: candidate.homeFactionId,
    loyalty: { ...candidate.loyalty },
    luck: candidate.luck,
    quirk: quirkView(candidate.quirkId),
    effects: classEffectsView(candidate.crewClass, candidate.rank),
    baseWageShareBp,
    effectiveWageShareBp: effectiveWageShareBp(baseWageShareBp, candidate.quirkId, ctx.ship.traits),
    signingBonusCredits: signingBonusCredits(candidate.rank, candidate.quirkId, ctx.ship.traits),
    hireable: reasons.length === 0,
    unavailableReasons: reasons
  };
}

/**
 * The candidate with `candidateId` on `stationId`'s board (at a station governed by `stationFactionId`, offering a board
 * of kind `boardProfile`) at `nowMs`, or undefined once its window has passed.
 */
export const findCandidate = (stationId, candidateId, nowMs, stationFactionId = '', boardProfile = CREW_BOARD_PROFILE.STANDARD) =>
  generateCrewBoard(stationId, nowMs, stationFactionId, boardProfile).candidates.find((candidate) => candidate.candidateId === candidateId);
