// The onboarding story and starter missions of one pilot (PlayerOnboarding). The server decides every step: it rolls the
// backstory, offers only the stances and motivations it allows, completes a step only when what the pilot did is on
// record, and grants each reward once (claimedMilestones).
import {
  M1_ORE_TYPES, M1_ORE_UNITS_MILLI, M1_PERMIT_CLAIM, M3_HULL_TIER, ONBOARDING_STATUS, ONBOARDING_STEPS, SKIPPABLE_STATUSES,
  STANCE_REP_CLAIM
} from '../config/onboarding.js';
import { PILOT_QUIRKS } from '../config/pilot-quirks.js';
import { CREW_STATUS, CREW_WAGE_SHARE_BP, MAX_STANDBY_CREW, startingMorale } from '../config/crew.js';
import { isFactionId } from '../config/factions.js';
import { backstorySeed, generateBackstory, offeredMotivations, rollPilotQuirk, stanceOptions, stanceStandings } from './backstory.js';
import { awardCaptainXp } from './captain.js';
import { currentLease } from './cargo.js';
import { boardingReasons, standbyCrewOf } from './crew.js';
import { generateCandidate } from './crew-generator.js';
import { unboughtUnits } from './ore-purchase.js';
import { LEDGER_REASONS, adjustReputation } from './reputation.js';
import { CREDIT_REASONS, changeCredits } from './credits.js';

const STATUS = ONBOARDING_STATUS;

/** The faction whose space `harbor` is in as `territory` (src/lib/territory.js) reports it, else independent. */
export async function spawnFactionOf(harbor, territory) {
  const cell = harbor && await territory?.lookup(harbor.h3Index);
  return isFactionId(cell?.controllingFactionId) ? cell.controllingFactionId : 'independent';
}

/** Inside the transaction that names the pilot: rolls its backstory, once. */
export async function createOnboarding(tx, { playerId, pilotName, spawnFactionId }) {
  const seed = backstorySeed(playerId, pilotName);
  await tx.playerOnboarding.createMany({
    data: [{
      playerId,
      status: STATUS.STORY_STANCE,
      backstorySeed: seed,
      spawnFactionId,
      backstory: generateBackstory(seed, { pilotName, spawnFactionId })
    }],
    skipDuplicates: true
  });
}

const claimsOf = (row) => (Array.isArray(row?.claimedMilestones) ? row.claimedMilestones : []);

/**
 * What the client shows of a pilot's onboarding, from its row (or none) and whether the pilot is named. A named pilot
 * without a row is from before the story.
 */
export function onboardingView(row, { named }) {
  const status = row?.status ?? (named ? STATUS.COMPLETED_LEGACY : STATUS.PILOT_SETUP);
  const quirk = PILOT_QUIRKS[row?.pilotQuirkId];
  return {
    status,
    ...(row?.backstory && { backstory: row.backstory, spawnFactionId: row.spawnFactionId }),
    ...(status === STATUS.STORY_STANCE && { stanceOptions: stanceOptions(row.backstory) }),
    ...(status === STATUS.MOTIVATION_SELECT && { offeredMotivations: offeredMotivations(row.backstorySeed, row.backstory) }),
    motivation: row?.motivation ?? null,
    pilotQuirk: quirk ? { id: row.pilotQuirkId, name: quirk.name } : null,
    claimedMilestones: claimsOf(row)
  };
}

/** `db` is the Prisma client or an open transaction. The onboarding view of `playerId`. */
export async function onboardingOf(db, playerId) {
  const player = await db.player.findUnique({ where: { id: playerId }, select: { pilotNamedAt: true, onboarding: true } });
  return onboardingView(player?.onboarding, { named: Boolean(player?.pilotNamedAt) });
}

// The functions below run inside a transaction holding the pilot's lock and answer `{ refused: <code> }` when they
// change nothing.

const rowOf = (tx, playerId) => tx.playerOnboarding.findUnique({ where: { playerId } });

/** Records the stance the pilot takes; the standing it moves is applied with the motivation. */
export async function chooseStance(tx, playerId, stance) {
  const row = await rowOf(tx, playerId);
  if (row?.status !== STATUS.STORY_STANCE) return { refused: 'onboarding_wrong_step' };
  if (!stanceOptions(row.backstory).includes(stance)) return { refused: 'stance_not_offered' };
  await tx.playerOnboarding.update({
    where: { playerId },
    data: { status: STATUS.MOTIVATION_SELECT, backstory: { ...row.backstory, factionStance: stance } }
  });
  return {};
}

/**
 * Takes one of the three offered motivations: rolls its pilot quirk onto the starter captain and moves the standing the
 * stance calls for, once.
 */
export async function chooseMotivation(tx, playerId, motivation) {
  const row = await rowOf(tx, playerId);
  if (row?.status !== STATUS.MOTIVATION_SELECT) return { refused: 'onboarding_wrong_step' };
  if (!offeredMotivations(row.backstorySeed, row.backstory).includes(motivation)) return { refused: 'motivation_not_offered' };
  const pilotQuirkId = rollPilotQuirk(row.backstorySeed, motivation);
  await tx.captain.updateMany({ where: { playerId, originType: 'STARTER' }, data: { quirkId: pilotQuirkId } });
  const claimed = claimsOf(row);
  if (!claimed.includes(STANCE_REP_CLAIM)) {
    for (const [factionId, delta] of stanceStandings(row.backstory, row.backstory.factionStance)) {
      await adjustReputation(tx, playerId, factionId, delta, { reason: LEDGER_REASONS.ONBOARDING_STANCE });
    }
  }
  await tx.playerOnboarding.update({
    where: { playerId },
    data: { status: STATUS.M0_INTRO, motivation, pilotQuirkId, claimedMilestones: [...new Set([...claimed, STANCE_REP_CLAIM])] }
  });
  return {};
}

/** Leaves the story and starter missions; whatever was already granted stays, and nothing more is. */
export async function skipOnboarding(tx, playerId) {
  const row = await rowOf(tx, playerId);
  if (row?.status === STATUS.SKIPPED) return {};
  if (!SKIPPABLE_STATUSES.includes(row?.status)) return { refused: 'onboarding_wrong_step' };
  await tx.playerOnboarding.update({ where: { playerId }, data: { status: STATUS.SKIPPED } });
  return {};
}

// The lots a refine job took out of the hold, less those it has stowed back in it, as negative amounts.
const refinedLotsOf = (job) => [
  ...job.inputLots,
  ...(job.collectedAt ? job.outputLots.map((lot) => ({ ...lot, units_milli: -lot.units_milli })) : [])
];

const soldLots = async (tx, playerId, since) =>
  (await tx.cargoSale.findMany({ where: { playerId, creditedAt: { gte: since } }, select: { items: true } }))
    .flatMap((sale) => sale.items);

// Whether what each step asks for is on record since the missions began. `ship` is lockActiveShip's result.
const DONE = Object.freeze({
  M0: () => true,
  // Ore mined and still aboard, already sold, left at a refiner or used up refining. Bought ore counts toward neither
  // this nor M2.
  M1: async (tx, playerId, row) => {
    const jobs = await tx.refineJob.findMany({
      where: { playerId, createdAt: { gte: row.startedAt } }, select: { inputLots: true, outputLots: true, collectedAt: true }
    });
    const mined = await unboughtUnits(tx, playerId, [
      ...((await currentLease(tx, playerId))?.lots ?? []),
      ...jobs.flatMap(refinedLotsOf),
      ...await soldLots(tx, playerId, row.startedAt)
    ]);
    return M1_ORE_TYPES.reduce((sum, type) => sum + (mined.get(type) ?? 0), 0) >= M1_ORE_UNITS_MILLI;
  },
  M2: async (tx, playerId, row) =>
    [...(await unboughtUnits(tx, playerId, await soldLots(tx, playerId, row.startedAt))).values()].some((units) => units > 0),
  M3: (tx, playerId, row, ship) => (ship.components.find((c) => c.type === 'HULL')?.tier ?? 1) >= M3_HULL_TIER,
  M4: async (tx, playerId, row, ship) =>
    await tx.crewShoreLeave.count({ where: { spaceshipId: ship.id, lastInnStayAtMs: { gte: BigInt(row.startedAt.getTime()) } } }) > 0,
  // A charting mission held, or already completed.
  M5: async (tx, playerId, row) => row.chartingCompletedAt !== null
    || (await tx.playerMission.findMany({ where: { playerId }, select: { offer: true } }))
      .some(({ offer }) => offer?.type === 'MISSION_TYPE_CHARTING'),
  M6: (tx, playerId, row) => row.chartingCompletedAt !== null,
  M7: (tx, playerId, row) => row.m7SiteClaimedAt !== null
});

// The free Navigation Novice M6 brings aboard, or on Harbor Standby when the ship cannot take one; null when neither
// has room.
async function hireNavigator(tx, playerId, ship) {
  const aboard = boardingReasons(ship, 'NAVIGATOR').length === 0;
  if (!aboard && (await standbyCrewOf(tx, playerId)).length >= MAX_STANDBY_CREW) return null;
  const candidate = generateCandidate(`onboarding:${playerId}`, 0, 0);
  return tx.crewMember.create({
    data: {
      playerId,
      spaceshipId: aboard ? ship.id : null,
      status: aboard ? CREW_STATUS.ACTIVE : CREW_STATUS.STANDBY,
      name: candidate.name,
      gender: candidate.gender,
      crewClass: 'NAVIGATOR',
      rank: 'NOVICE',
      quirkId: candidate.quirkId,
      morale: startingMorale(candidate.quirkId, ship.traits),
      wageShareBp: CREW_WAGE_SHARE_BP.NOVICE,
      homeFactionId: candidate.homeFactionId,
      loyaltyAlpha: candidate.loyalty.alpha,
      loyaltyBeta: candidate.loyalty.beta,
      loyaltyGamma: candidate.loyalty.gamma,
      luck: candidate.luck,
      hiredAtStationId: 'onboarding'
    }
  });
}

/**
 * Completes `step` (M0 to M7) for the pilot of `ship` (lockActiveShip's result): grants its reward and moves to the
 * next. A step already passed answers `{ granted: null }`, so a repeat is harmless.
 */
export async function advanceOnboarding(tx, playerId, ship, step, now = new Date()) {
  const row = await rowOf(tx, playerId);
  const { status, next, reward } = ONBOARDING_STEPS[step];
  if (row?.status !== status) {
    const order = Object.values(ONBOARDING_STEPS).map((entry) => entry.status);
    const at = row?.status === STATUS.COMPLETED ? order.length : order.indexOf(row?.status);
    return at > order.indexOf(status) ? { granted: null } : { refused: 'onboarding_wrong_step' };
  }
  if (!await DONE[step](tx, playerId, row, ship)) return { refused: 'onboarding_step_incomplete' };

  const claimed = claimsOf(row);
  const granted = {};
  if (reward.claim && !claimed.includes(reward.claim)) {
    if (reward.navigator) {
      const navigator = await hireNavigator(tx, playerId, ship);
      if (!navigator) return { refused: 'onboarding_crew_roster_full' };
      granted.crewId = navigator.id;
    }
    if (reward.credits) {
      await changeCredits(tx, playerId, reward.credits, { reason: CREDIT_REASONS.ONBOARDING_REWARD, referenceId: reward.claim });
      granted.credits = reward.credits;
    }
    if (reward.xp) {
      granted.xp = (await awardCaptainXp(tx, ship.captain, reward.xp, { traits: ship.traits })).xpGained;
    }
  }
  await tx.playerOnboarding.update({
    where: { playerId },
    data: {
      status: next,
      claimedMilestones: [...new Set([...claimed, ...(reward.claim ? [reward.claim] : [])])],
      ...(step === 'M0' && { startedAt: now })
    }
  });
  return { granted };
}

/** A charting mission settled since the missions began is the one M5 and M6 ask for. */
export const recordOnboardingCharting = (tx, playerId, now = new Date()) =>
  tx.playerOnboarding.updateMany({
    where: { playerId, startedAt: { not: null }, chartingCompletedAt: null },
    data: { chartingCompletedAt: now }
  });

/** An expedition settled during M7 is the site it asked for. */
export const recordOnboardingExpedition = (tx, playerId, now = new Date()) =>
  tx.playerOnboarding.updateMany({
    where: { playerId, status: STATUS.M7_ACTIVE, m7SiteClaimedAt: null },
    data: { m7SiteClaimedAt: now }
  });

/**
 * The First-Charter Trainee Permit: true, once, for a pilot on M1, whose first mining permit then costs nothing.
 */
export async function redeemTraineePermit(tx, playerId) {
  const row = await rowOf(tx, playerId);
  if (row?.status !== STATUS.M1_ACTIVE || claimsOf(row).includes(M1_PERMIT_CLAIM)) return false;
  await tx.playerOnboarding.update({ where: { playerId }, data: { claimedMilestones: [...claimsOf(row), M1_PERMIT_CLAIM] } });
  return true;
}
