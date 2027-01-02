// The Long Table's record and its answers (eotha-contracts 1.89.0): the week's regulars, the second, the stored hand, its
// deadlines and its prize. The rules are src/lib/long-table-game.js, the routes src/routes/game/long-table.js. Every
// function that takes `tx` runs inside a transaction holding the pilot's lock.
//
// The stored hand is the truth. It holds every seat's cards and the seed of the hand's draws: neither is logged, and only
// what handView and the hand's steps carry is ever sent.
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { CASINO_DAY_MS } from '../config/casino.js';
import { effectiveMoraleMult } from '../config/crew.js';
import {
  LONG_TABLE_EFFECT_TEXTS, LONG_TABLE_INTRO_LINES, LONG_TABLE_PRIZE_FIRST_CREDITS, LONG_TABLE_PRIZE_SECOND_CREDITS,
  LONG_TABLE_REGULARS, LONG_TABLE_REGULARS_BY_ID, LONG_TABLE_RULES_TEXT, LONG_TABLE_USED_LINES
} from '../config/long-table.js';
import { casinoDayOf, casinoTerms, payTablePrize, tablePrizeLeft } from './casino.js';
import { activeCrewOf } from './crew.js';
import { isTraumatized } from './infirmary.js';
import {
  applyMove, checkMove, dealHand, habitBrain, leadSeat, leaveHand, resultOf, runDeadlines, seatViews, secondEffects,
  secondModifiers, startHand, stewardLine, wireSign
} from './long-table-game.js';

/**
 * Where a hand's chance and time come from. Tests replace these to pin a deal, script the regulars or pass a deadline.
 * `draws(seed)` is the hand's source of draws: the same number for the same key, whenever it is asked.
 */
export const longTableHouse = {
  now: () => Date.now(),
  newSeed: () => randomBytes(32).toString('hex'),
  draws: (seed) => (key) => createHmac('sha256', Buffer.from(seed, 'hex')).update(key).digest().readUInt32BE(0) / 0x1_0000_0000,
  deal: dealHand,
  brain: habitBrain
};

const toolsFor = (seed) => ({ draw: longTableHouse.draws(seed), brain: longTableHouse.brain });

// --- The week's regulars ---------------------------------------------------------------------------------

// Day 0 of the epoch was a Thursday: a week runs from Monday 00:00 UTC.
const weekOf = (ms) => Math.floor((casinoDayOf(ms) + 3) / 7);
const weekStartsAtMs = (week) => (week * 7 - 3) * CASINO_DAY_MS;

/** The three regulars of the casino `stationId` in the week of `nowMs`, in seat order, and when the next three sit down. */
export function weeklyRegulars(stationId, nowMs) {
  const week = weekOf(nowMs);
  const monday = new Date(weekStartsAtMs(week)).toISOString().slice(0, 10);
  const hash = createHash('sha256').update(`${stationId.toLowerCase()}:${monday}`).digest();
  const pool = LONG_TABLE_REGULARS.map((regular) => regular.id);
  const regulars = [0, 1, 2].map((index) => pool.splice(hash.readUInt32BE(index * 4) % pool.length, 1)[0]);
  return { regulars, nextAtMs: weekStartsAtMs(week + 1) };
}

const regularView = (id) => {
  const { name, look, lines } = LONG_TABLE_REGULARS_BY_ID[id];
  return {
    regular_id: id,
    name,
    look,
    greeting_line: lines.greeting,
    claim_lines: [...lines.claim],
    yield_line: lines.yield,
    catch_line: lines.catch,
    caught_line: lines.caught,
    wrong_doubt_line: lines.wrongDoubt,
    close_line: lines.close
  };
};

// --- The second ------------------------------------------------------------------------------------------

/** A crew member as a second: the LongTableSecond sent and the numbers the hand is played with. */
export function secondOf(member) {
  const modifiers = secondModifiers(member, {
    classMult: effectiveMoraleMult(member),
    // The morale band alone: no quirk's shift of it.
    quirkMult: effectiveMoraleMult({ ...member, quirkId: null })
  });
  const effects = secondEffects(modifiers);
  return {
    view: {
      crew_id: member.id,
      name: member.name,
      class_id: member.crewClass,
      rank_id: member.rank,
      quirk_id: member.quirkId ?? '',
      effects: effects.map((effect) => `LONG_TABLE_SECOND_EFFECT_${effect}`),
      effect_texts: effects.map((effect) => LONG_TABLE_EFFECT_TEXTS[effect])
    },
    modifiers
  };
}

// The crew who may come: aboard the active ship, active, not resigned (morale 0), not incapacitated and not detained.
async function availableSeconds(db, playerId, nowMs) {
  const ship = await db.spaceship.findFirst({ where: { playerId, active: true }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  const crew = ship ? await activeCrewOf(db, ship.id) : [];
  return crew.filter((member) => member.morale > 0 && !member.detained && !isTraumatized(member, nowMs));
}

// --- The stored hand -------------------------------------------------------------------------------------

const save = (tx, row, state) => tx.longTableHand.update({ where: { playerId: row.playerId }, data: { state } });

// A hand that has just ended: its result, and for a finished one the prize, paid on the day of its last move or deadline.
async function conclude(tx, row, state, nowMs) {
  const draw = longTableHouse.draws(row.seed);
  const left = state.status === 'LEFT';
  const { place, tied, prize_credits: prize, standings } = left
    ? { place: 0, tied: false, prize_credits: 0, standings: [] }
    : resultOf(state);
  const paid = prize > 0
    ? await payTablePrize(tx, row.playerId, casinoDayOf(state.endedAtMs), prize, nowMs, row.handId)
    : 0;
  state.result = {
    place,
    tied,
    prize_credits: prize,
    paid_credits: paid,
    standings,
    steward_line: stewardLine({ status: state.status, place, tied, prize, paid }, draw('steward')),
    ended_at_ms: state.endedAtMs
  };
}

/** The pilot's latest hand (LongTableHand row) with every deadline passed by `nowMs` carried out and settled, or null. */
export async function currentHand(tx, playerId, nowMs) {
  const row = await tx.longTableHand.findUnique({ where: { playerId } });
  if (row?.state.status !== 'RUNNING') return row;
  const { state, steps } = runDeadlines(row.state, nowMs, toolsFor(row.seed));
  if (steps.length === 0) return row;
  if (state.status !== 'RUNNING') await conclude(tx, row, state, nowMs);
  return save(tx, row, state);
}

// --- The moves -------------------------------------------------------------------------------------------
// Each answers `{ result, row, fromStep }`: the result named as in LongTableActionResult without its prefix, the latest
// hand, and the first step the answer carries (absent: none).

/** Deals a hand at the casino `stationId`, unless one is running, today's table is used or the second may not come. */
export async function sitDown(tx, playerId, stationId, secondCrewId, nowMs) {
  const row = await currentHand(tx, playerId, nowMs);
  if (row?.state.status === 'RUNNING') return { result: 'ALREADY_APPLIED', row, fromStep: 1 };
  const day = casinoDayOf(nowMs);
  if (row?.dealtDay === day) return { result: 'TABLE_USED', row };
  let second = null;
  if (secondCrewId) {
    const member = (await availableSeconds(tx, playerId, nowMs)).find((entry) => entry.id === secondCrewId.toLowerCase());
    if (!member) return { result: 'SECOND_UNAVAILABLE', row };
    second = secondOf(member);
  }
  const seed = longTableHouse.newSeed();
  const tools = toolsFor(seed);
  const { state } = startHand({
    regulars: [null, ...weeklyRegulars(stationId, nowMs).regulars],
    second,
    deal: longTableHouse.deal(tools.draw),
    nowMs
  }, tools);
  const dealt = { handId: randomUUID(), dealtDay: day, seed, state };
  const next = await tx.longTableHand.upsert({ where: { playerId }, create: { playerId, ...dealt }, update: dealt });
  return { result: 'OK', row: next, fromStep: 1 };
}

const isHand = (row, handId) => row !== null && row.handId === handId.toLowerCase();

/** Plays or answers: `move` is checkMove's, with the `handId` it names. */
export async function makeMove(tx, playerId, { handId, ...move }, nowMs) {
  const row = await currentHand(tx, playerId, nowMs);
  if (!isHand(row, handId)) return { result: 'NO_HAND', row };
  const { result, fromStep } = checkMove(row.state, move);
  if (result !== 'OK') return { result, row, fromStep };
  const { state, steps } = applyMove(row.state, move, nowMs, toolsFor(row.seed));
  if (state.status !== 'RUNNING') await conclude(tx, row, state, nowMs);
  return { result, row: await save(tx, row, state), fromStep: steps[0].step_no };
}

/** Leaves the running hand: no prize, and today's table stays used. */
export async function leaveTable(tx, playerId, handId, nowMs) {
  const row = await currentHand(tx, playerId, nowMs);
  if (!isHand(row, handId)) return { result: 'NO_HAND', row };
  if (row.state.status === 'LEFT') return { result: 'ALREADY_APPLIED', row };
  if (row.state.status !== 'RUNNING') return { result: 'HAND_OVER', row };
  const state = leaveHand(row.state, nowMs);
  await conclude(tx, row, state, nowMs);
  return { result: 'OK', row: await save(tx, row, state) };
}

// --- The answers -----------------------------------------------------------------------------------------

/** The stored hand as the pilot may see it at `nowMs` (LongTableHand). */
export function handView({ handId, state }, nowMs) {
  const running = state.status === 'RUNNING';
  const { decision } = state;
  return {
    hand_id: handId,
    status: `LONG_TABLE_HAND_STATUS_${state.status}`,
    round: state.round,
    target_sign: wireSign(state.targets[state.round - 1]),
    lead_seat: leadSeat(state),
    seats: seatViews(state),
    regulars: state.regulars.filter((id) => id !== null).map(regularView),
    cards: running ? state.hands[0].map((card) => ({ card_no: card.no, sign: wireSign(card.sign) })) : [],
    ...(state.second && { second: state.second.view }),
    flipped: state.flipped,
    ...(running && {
      decision: {
        decision_no: decision.no,
        kind: `LONG_TABLE_DECISION_KIND_${decision.kind}`,
        ...(decision.claimer !== undefined && { claimer_seat: decision.claimer }),
        deadline_ms: decision.deadlineMs,
        time_limit_ms: decision.timeLimitMs,
        time_left_ms: Math.max(0, decision.deadlineMs - nowMs)
      }
    }),
    last_step_no: state.steps.length,
    ...(!running && { result: state.result })
  };
}

/** `db` is the Prisma client. A move's `{ result, row, fromStep }` as a LongTableResponse, with the terms as they stand. */
export async function tableResponse(db, playerId, { result, row, fromStep }) {
  const terms = await casinoTerms(db, playerId, longTableHouse.now());
  return {
    result: `LONG_TABLE_ACTION_RESULT_${result}`,
    ...(row && { hand: handView(row, longTableHouse.now()) }),
    steps: row && fromStep !== undefined ? row.state.steps.slice(fromStep - 1) : [],
    terms
  };
}

// One of `lines` for the day `nowMs` falls in, the same for every pilot.
const lineOfDay = (lines, nowMs) => lines[casinoDayOf(nowMs) % lines.length];

/** `db` is the Prisma client. The table before sitting down (LongTableInfo); `row` is currentHand's. */
export async function tableInfo(db, playerId, stationId, row, nowMs) {
  const { regulars, nextAtMs } = weeklyRegulars(stationId, nowMs);
  const used = row?.dealtDay === casinoDayOf(nowMs);
  return {
    regulars: regulars.map(regularView),
    next_regulars_at_ms: nextAtMs,
    table_used_today: used,
    hand_running: row?.state.status === 'RUNNING',
    first_prize_credits: LONG_TABLE_PRIZE_FIRST_CREDITS,
    second_prize_credits: LONG_TABLE_PRIZE_SECOND_CREDITS,
    daily_prize_left_credits: await tablePrizeLeft(db, playerId, nowMs),
    terms: await casinoTerms(db, playerId, nowMs),
    seconds: (await availableSeconds(db, playerId, nowMs)).map((member) => secondOf(member).view),
    steward_line: lineOfDay(used ? LONG_TABLE_USED_LINES : LONG_TABLE_INTRO_LINES, nowMs),
    rules_text: LONG_TABLE_RULES_TEXT
  };
}
