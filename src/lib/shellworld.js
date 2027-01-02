// The pilot's shellworld runs and exotic blueprints (eotha-contracts 1.88.0). One run per pilot, week and shellworld:
// a permit is signed into the crew manifest until the engine reports the run started or its result is settled, and the
// result is settled once per run. Every write runs in a transaction holding the pilot's lock.
import { randomBytes } from 'node:crypto';
import {
  SHELLWORLD_CORE_BLUEPRINTS, SHELLWORLD_END_CORE_CLEARED, SHELLWORLD_RUN_ID_BYTES, SHELLWORLD_WEEK_MS,
  SHELLWORLD_WEEK_OFFSET_MS
} from '../config/shellworld.js';

/** The week of `nowMs`, as a run permit numbers it. */
export const shellworldWeek = (nowMs) => Math.floor((nowMs - SHELLWORLD_WEEK_OFFSET_MS) / SHELLWORLD_WEEK_MS);

/** When the week `week` starts, in Unix ms. */
export const shellworldWeekStartMs = (week) => week * SHELLWORLD_WEEK_MS + SHELLWORLD_WEEK_OFFSET_MS;

/** `runId` (16 bytes, or their base64) as ShellworldRun stores it. */
export const runIdKey = (runId) => (typeof runId === 'string' ? Buffer.from(runId, 'base64') : Buffer.from(runId)).toString('hex');

const isUsed = (run) => Boolean(run?.startedAt || run?.settledAt);

// `db` is the Prisma client or an open transaction. The pilot's ShellworldPilot row, or its empty state.
const pilotRow = async (db, playerId) =>
  await db.shellworldPilot.findUnique({ where: { playerId } }) ?? { blueprints: 0, coreClearedAt: null };

/** How many unused exotic blueprints the pilot holds. */
export const blueprintsHeld = async (db, playerId) => (await pilotRow(db, playerId)).blueprints;

/** Takes one blueprint, inside transaction `tx`. Returns false when the pilot holds none. */
export async function useBlueprint(tx, playerId) {
  const { count } = await tx.shellworldPilot.updateMany({
    where: { playerId, blueprints: { gte: 1 } }, data: { blueprints: { decrement: 1 } }
  });
  return count === 1;
}

/**
 * Inside a transaction holding the pilot's lock: the permit of the pilot's run of this week on the shellworld in
 * `regionH3`, as the crew manifest states it, or null when that run is used. The first call of a week draws the
 * run_id; every later one repeats it.
 */
export async function runPermit(tx, playerId, regionH3, nowMs) {
  const week = shellworldWeek(nowMs);
  const where = { playerId_week_regionH3: { playerId, week, regionH3 } };
  const run = await tx.shellworldRun.findUnique({ where })
    ?? await tx.shellworldRun.create({
      data: { playerId, week, regionH3, runId: randomBytes(SHELLWORLD_RUN_ID_BYTES).toString('hex') }
    });
  if (isUsed(run)) return null;
  const { coreClearedAt } = await pilotRow(tx, playerId);
  return { regionH3, week, runId: Buffer.from(run.runId, 'hex'), coreClearedBefore: coreClearedAt !== null };
}

/**
 * Inside a transaction holding the pilot's lock: records the starts (ShellworldRunStart) of a ship state report. A
 * run_id this service did not issue to the pilot changes nothing, and neither does a repeat.
 */
export async function recordRunStarts(tx, playerId, starts, nowMs) {
  for (const start of starts) {
    const atMs = Number(start.startedAtMs);
    const startedAt = new Date(Number.isSafeInteger(atMs) && atMs > 0 && atMs <= nowMs ? atMs : nowMs);
    await tx.shellworldRun.updateMany({
      where: { playerId, runId: runIdKey(start.runId), startedAt: null }, data: { startedAt }
    });
  }
}

/**
 * Inside transaction `tx`: the run a signed ShellworldResult is for, `{ run }`, or `{ problem }` when the result can
 * never be settled: this service issued no such run to the pilot, or has settled it already.
 */
export async function runOfResult(tx, playerId, { regionH3, week, runId }) {
  const run = await tx.shellworldRun.findUnique({ where: { runId: runIdKey(runId) } });
  if (!run || run.playerId !== playerId || run.regionH3 !== regionH3 || run.week !== week) {
    return { problem: 'shellworld names a run this service did not issue to this pilot' };
  }
  if (run.settledAt) return { problem: 'shellworld names a run this pilot has already settled' };
  return { run };
}

/** `ShellworldSettlement` of a settled run, as its record keeps it. */
export const settlementView = (run) => ({
  region_h3: run.regionH3,
  shells_cleared: run.shellsCleared,
  first_core: run.firstCore,
  blueprints_awarded: run.blueprintsAwarded,
  blueprints_held: run.blueprintsHeld
});

/** The settlement the claim `nonceHex` made, or null when it was no shellworld claim. */
export async function settlementOfClaim(db, nonceHex) {
  const run = await db.shellworldRun.findUnique({ where: { claimNonceHex: nonceHex } });
  return run ? settlementView(run) : null;
}

/**
 * Inside the settlement's transaction: marks `run` (runOfResult) settled by the signed `result` of the claim
 * `nonceHex` and gives the core's blueprint: when every shell was cleared and this service has recorded no cleared
 * core for the pilot, or else when the engine's draw was won. Returns `ShellworldSettlement`.
 */
export async function settleRun(tx, playerId, run, result, nonceHex, now) {
  const cleared = result.end === SHELLWORLD_END_CORE_CLEARED;
  const firstCore = cleared && (await pilotRow(tx, playerId)).coreClearedAt === null;
  const awarded = firstCore || (cleared && result.coreDrawWon) ? SHELLWORLD_CORE_BLUEPRINTS : 0;
  const data = { blueprints: { increment: awarded }, ...(firstCore && { coreClearedAt: now }) };
  const pilot = await tx.shellworldPilot.upsert({
    where: { playerId },
    update: data,
    create: { playerId, blueprints: awarded, ...(firstCore && { coreClearedAt: now }) }
  });
  const settled = await tx.shellworldRun.update({
    where: { runId: run.runId },
    data: {
      settledAt: now,
      claimNonceHex: nonceHex,
      shellsCleared: result.shellsCleared,
      end: result.end,
      firstCore,
      blueprintsAwarded: awarded,
      blueprintsHeld: pilot.blueprints
    }
  });
  return settlementView(settled);
}

/** `ShellworldTerms` of the shellworld in `regionH3` for the pilot at `nowMs`. Changes nothing. */
export async function shellworldTerms(db, playerId, regionH3, nowMs) {
  const week = shellworldWeek(nowMs);
  const run = await db.shellworldRun.findUnique({ where: { playerId_week_regionH3: { playerId, week, regionH3 } } });
  const { blueprints, coreClearedAt } = await pilotRow(db, playerId);
  return {
    region_h3: regionH3,
    week,
    run_used: isUsed(run),
    next_week_at_ms: shellworldWeekStartMs(week + 1),
    core_cleared_before: coreClearedAt !== null,
    blueprints_held: blueprints
  };
}
