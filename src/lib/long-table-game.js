// The rules of the Long Table (eotha-contracts 1.89.0, README "The Long Table"), apart from the route and the database:
// a state, a move and a source of draws go in, a new state and the steps it made come out. Nothing here reads a clock,
// rolls a die or changes what it was given; the numbers and texts are src/config/long-table.js.
//
// `tools` is `{ draw, brain }`. `draw(key)` answers a number in [0, 1) that is the same for the same key in one hand, so
// a hand replays exactly. `brain` is what a computer seat does (habitBrain): it is shown only what that seat may know.
//
// A seat is the pilot's when `regulars[seat]` is null; the others are played by the brain at once. The state holds every
// hand, so it never leaves the server: a client is sent the steps and the views src/lib/long-table.js builds.
import {
  LONG_TABLE_BASE_TELL_OBSERVE, LONG_TABLE_BLANK, LONG_TABLE_BLANKS, LONG_TABLE_BLUFF_RANGE, LONG_TABLE_CARDS_PER_SIGN,
  LONG_TABLE_CATCH_PTS, LONG_TABLE_CLASS_EFFECTS, LONG_TABLE_DOUBT_RANGE, LONG_TABLE_FEW_LEFT_DOUBT_BONUS,
  LONG_TABLE_HAND_SIZE, LONG_TABLE_IMPOSSIBLE_DOUBT, LONG_TABLE_MATCH_PTS, LONG_TABLE_NERVOUS_DOUBT_BONUS,
  LONG_TABLE_PLAY_TIMEOUT_MS, LONG_TABLE_PRIZE_FIRST_CREDITS, LONG_TABLE_PRIZE_SECOND_CREDITS, LONG_TABLE_QUIRK_EFFECTS,
  LONG_TABLE_REGULARS_BY_ID, LONG_TABLE_RESPONSE_TIMEOUT_MS, LONG_TABLE_RESULT_LINES, LONG_TABLE_SEATS,
  LONG_TABLE_SECOND_CAPS, LONG_TABLE_SEEN_TELL_DOUBT_BONUS, LONG_TABLE_SIGNS, LONG_TABLE_STEP_MS,
  LONG_TABLE_WRONG_DOUBT_PEN, nervousCue
} from '../config/long-table.js';

const clamp = (value, [low, high]) => Math.min(high, Math.max(low, value));
const pick = (list, roll) => list[Math.floor(roll * list.length)];
export const wireSign = (sign) => `LONG_TABLE_SIGN_${sign}`;

// --- The deal --------------------------------------------------------------------------------------------

/** `{ hands, lead, targets }`: six cards for each seat from a shuffled deck, the first lead and each round's sign. */
export function dealHand(draw) {
  const deck = [
    ...LONG_TABLE_SIGNS.flatMap((sign) => Array(LONG_TABLE_CARDS_PER_SIGN).fill(sign)),
    ...Array(LONG_TABLE_BLANKS).fill(LONG_TABLE_BLANK)
  ];
  for (let i = deck.length - 1; i > 0; i -= 1) {
    const j = Math.floor(draw(`deal:${i}`) * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return {
    hands: Array.from({ length: LONG_TABLE_SEATS }, (_, seat) => deck.slice(seat * LONG_TABLE_HAND_SIZE, (seat + 1) * LONG_TABLE_HAND_SIZE)),
    lead: Math.floor(draw('lead') * LONG_TABLE_SEATS),
    targets: Array.from({ length: LONG_TABLE_HAND_SIZE }, (_, round) => pick(LONG_TABLE_SIGNS, draw(`target:${round + 1}`)))
  };
}

// --- The second ------------------------------------------------------------------------------------------

const RANK_ORDER = ['NOVICE', 'ADEPT', 'MASTER'];

/**
 * What a crew member does at the table. `classMult` scales the class's effect (the effective morale multiplier) and
 * `quirkMult` the quirk's (the morale band alone). A member who gives the pilot away does so whatever they are.
 */
export function secondModifiers({ crewClass, rank, quirkId }, { classMult, quirkMult }) {
  const byClass = LONG_TABLE_CLASS_EFFECTS[crewClass] ?? {};
  const byQuirk = LONG_TABLE_QUIRK_EFFECTS[quirkId] ?? {};
  const total = (name) => Math.min(
    LONG_TABLE_SECOND_CAPS[name],
    (byClass[name]?.[RANK_ORDER.indexOf(rank)] ?? 0) * classMult + (byQuirk[name] ?? 0) * quirkMult
  );
  return {
    tell: total('tell'),
    ignoreFalseTell: total('ignoreFalseTell'),
    doubtReduce: total('doubtReduce'),
    nervous: byQuirk.nervous ?? 0
  };
}

/** The effects of `modifiers` by name, in the contract enum's order. */
export const secondEffects = (modifiers) => [
  modifiers.tell > 0 && 'READS_TELLS',
  modifiers.ignoreFalseTell > 0 && 'SKIPS_FALSE_TELLS',
  modifiers.doubtReduce > 0 && 'SOFTENS_DOUBTS',
  modifiers.nervous > 0 && 'GIVES_PILOT_AWAY'
].filter(Boolean);

// --- The regulars ----------------------------------------------------------------------------------------

function bluffOdds(habit, { hand, target, round, turn, score, otherScores, lastSuccess }) {
  let odds = habit.bluff;
  if (habit.kind === 'SUN_BLUFF' && target === habit.sign) odds += habit.boost;
  else if (habit.kind === 'LATE_BLUFFER' && round >= habit.lateRound) odds = habit.lateBluff;
  else if (habit.kind === 'CHASER' && score < Math.max(...otherScores)) odds = habit.behindBluff;
  else if (habit.kind === 'FIRST_SEAT_BLUFF' && turn === 0) odds = habit.firstBluff;
  else if (habit.kind === 'BLANK_DUMPER' && hand.some((card) => card.sign === LONG_TABLE_BLANK)) odds = habit.blankBluff;
  else if (habit.kind === 'STREAKY' && lastSuccess !== null) odds = lastSuccess ? habit.hotBluff : habit.coldBluff;
  return clamp(odds, LONG_TABLE_BLUFF_RANGE);
}

function doubtOdds(habit, view) {
  const { hand, target, round, claimer, offset, flippedTarget, grudge, spotted, nervous, doubtReduce } = view;
  const outside = LONG_TABLE_CARDS_PER_SIGN - hand.filter((card) => card.sign === target).length - flippedTarget;
  if (outside <= 0) return LONG_TABLE_IMPOSSIBLE_DOUBT;
  let odds = habit.doubt;
  if (habit.kind === 'GRUDGE' && grudge === claimer) odds += habit.grudgeDoubt;
  else if (habit.kind === 'LAST_CHECK_DOUBT' && offset === LONG_TABLE_SEATS - 1) odds += habit.lastDoubt;
  else if (habit.kind === 'SCARCITY_DOUBT' && flippedTarget >= habit.scarceFlipped) odds += habit.scarceDoubt;
  else if (habit.kind === 'SLOW_WARMUP' && round >= habit.lateRound) odds = habit.lateDoubt;
  odds -= doubtReduce;
  if (nervous) odds += LONG_TABLE_NERVOUS_DOUBT_BONUS;
  if (outside <= 1) odds += LONG_TABLE_FEW_LEFT_DOUBT_BONUS;
  if (spotted) odds += LONG_TABLE_SEEN_TELL_DOUBT_BONUS;
  return clamp(odds, LONG_TABLE_DOUBT_RANGE);
}

/** The regulars' habits: what a computer seat lays, and whether it doubts. */
export const habitBrain = Object.freeze({
  /** `{ cardNo, claim, tell }`; `tell` is 'BLUFF' or 'FALSE' when the seat shows its tell, else null. */
  play(view, chance) {
    const { habit } = LONG_TABLE_REGULARS_BY_ID[view.regular];
    const match = view.hand.find((card) => card.sign === view.target);
    if (match) return { cardNo: match.no, claim: true, tell: chance('tell') < habit.falseTell ? 'FALSE' : null };
    const card = view.hand.find((entry) => entry.sign === LONG_TABLE_BLANK) ?? view.hand[0];
    if (chance('play') >= bluffOdds(habit, view)) return { cardNo: card.no, claim: false, tell: null };
    return { cardNo: card.no, claim: true, tell: chance('tell') < habit.tell ? 'BLUFF' : null };
  },
  doubts(view, chance) {
    return chance('doubt') < doubtOdds(LONG_TABLE_REGULARS_BY_ID[view.regular].habit, view);
  }
});

// --- The hand --------------------------------------------------------------------------------------------

const isPilot = (state, seat) => state.regulars[seat] === null;
const linesOf = (state, seat) => LONG_TABLE_REGULARS_BY_ID[state.regulars[seat]].lines;
const say = (state, seat, text) => (isPilot(state, seat) ? [] : [{ seat, text: text(linesOf(state, seat)) }]);
const targetOf = (state) => state.targets[state.round - 1];

// Adds a step, with the standings and flipped cards as they are now: apply what it did before calling this.
function emit(state, kind, { seat = 0, lines = [], ...fields } = {}) {
  const step = {
    step_no: state.steps.length + 1,
    kind: `LONG_TABLE_STEP_KIND_${kind}`,
    round: state.round,
    seat,
    ...(!['DEAL', 'END'].includes(kind) && { target_sign: wireSign(targetOf(state)) }),
    ...fields,
    lines,
    seats: seatViews(state),
    flipped: { ...state.flipped }
  };
  state.steps.push(step);
  return step.step_no;
}

/** All four seats' public standing (LongTableSeat). */
export const seatViews = (state) => state.seats.map((entry, seat) => ({
  seat,
  regular_id: state.regulars[seat] ?? '',
  score: entry.score,
  catches: entry.catches,
  cards_left: state.hands[seat].length
}));

function openRound(state, round) {
  state.round = round;
  state.turn = 0;
  emit(state, 'ROUND', { seat: leadSeat(state) });
}

export const leadSeat = (state) => (state.lead + state.round - 1) % LONG_TABLE_SEATS;

// Asks the pilot, who has the limit and the time the new steps take to be shown.
function ask(state, kind, atMs, claimer) {
  const limit = kind === 'PLAY' ? LONG_TABLE_PLAY_TIMEOUT_MS : LONG_TABLE_RESPONSE_TIMEOUT_MS;
  state.decision = {
    no: state.moves.length + 1,
    kind,
    ...(claimer !== undefined && { claimer }),
    timeLimitMs: limit,
    deadlineMs: atMs + limit + LONG_TABLE_STEP_MS * (state.steps.length - state.askedStep)
  };
  state.askedStep = state.steps.length;
}

// `seat` lays `cardNo` face down. Returns the step's number.
function lay(state, seat, { cardNo, claim, tell }, { draw }, { timedOut = false } = {}) {
  const hand = state.hands[seat];
  const [card] = hand.splice(hand.findIndex((entry) => entry.no === cardNo), 1);
  const { round } = state;
  if (!claim) {
    const stepNo = emit(state, 'YIELD', { seat, lines: say(state, seat, (lines) => lines.yield), ...(timedOut && { timed_out: true }) });
    state.turn += 1;
    return stepNo;
  }
  const mods = state.second?.modifiers;
  const pilot = isPilot(state, seat);
  const nervous = pilot && Boolean(mods?.nervous) && card.sign !== targetOf(state) && draw(`nervous:${round}`) < mods.nervous;
  state.pending = { claimer: seat, sign: card.sign, tell, nervous, offset: 1 };
  return emit(state, 'CLAIM', {
    seat,
    ...(tellSeen(state, seat, tell, draw) && { tell_cue: LONG_TABLE_REGULARS_BY_ID[state.regulars[seat]].tellCue }),
    ...(nervous && { nervous_cue: nervousCue(state.second.view.name) }),
    lines: say(state, seat, (lines) => pick(lines.claim, draw(`say:${round}:${seat}`)))
  });
}

// Whether the pilot notices the tell a regular showed.
function tellSeen(state, claimer, tell, draw) {
  const pilot = state.regulars.indexOf(null);
  if (!tell || pilot < 0) return false;
  const mods = state.second?.modifiers;
  if (draw(`spot:${state.round}:${claimer}:${pilot}`) >= LONG_TABLE_BASE_TELL_OBSERVE + (mods?.tell ?? 0)) return false;
  return !(tell === 'FALSE' && draw(`ignore:${state.round}:${claimer}`) < (mods?.ignoreFalseTell ?? 0));
}

function accept(state, seat, timedOut = false) {
  const { claimer } = state.pending;
  state.pending.offset += 1;
  return emit(state, 'ACCEPT', { seat, claimer_seat: claimer, ...(timedOut && { timed_out: true }) });
}

function doubt(state, seat) {
  const { claimer, sign } = state.pending;
  const honest = sign === targetOf(state);
  const claimed = state.seats[claimer];
  const doubter = state.seats[seat];
  state.flipped[sign.toLowerCase()] += 1;
  claimed.lastSuccess = honest;
  let lines;
  if (honest) {
    claimed.score += LONG_TABLE_MATCH_PTS;
    doubter.score -= LONG_TABLE_WRONG_DOUBT_PEN;
    lines = say(state, seat, (entry) => entry.wrongDoubt);
  } else {
    claimed.grudge = seat;
    doubter.score += LONG_TABLE_CATCH_PTS;
    doubter.catches += 1;
    lines = [...say(state, seat, (entry) => entry.catch), ...say(state, claimer, (entry) => entry.caught)];
  }
  state.pending = null;
  state.turn += 1;
  return emit(state, 'DOUBT', { seat, claimer_seat: claimer, revealed_sign: wireSign(sign), claim_was_true: honest, lines });
}

function stand(state) {
  const { claimer } = state.pending;
  state.seats[claimer].score += LONG_TABLE_MATCH_PTS;
  state.seats[claimer].lastSuccess = true;
  state.pending = null;
  state.turn += 1;
  emit(state, 'STAND', { claimer_seat: claimer });
}

// Plays the computer seats until the pilot is asked something or the hand ends, at `atMs`.
function proceed(state, atMs, tools) {
  const { brain, draw } = tools;
  for (;;) {
    const { round, pending } = state;
    if (pending) {
      if (pending.offset >= LONG_TABLE_SEATS) {
        stand(state);
        continue;
      }
      const seat = (pending.claimer + pending.offset) % LONG_TABLE_SEATS;
      if (isPilot(state, seat)) return ask(state, 'ANSWER', atMs, pending.claimer);
      const chance = (name) => draw(`${name}:${round}:${pending.claimer}:${seat}`);
      const pilotClaims = isPilot(state, pending.claimer);
      const view = {
        regular: state.regulars[seat],
        seat,
        claimer: pending.claimer,
        offset: pending.offset,
        hand: structuredClone(state.hands[seat]),
        target: targetOf(state),
        round,
        flippedTarget: state.flipped[targetOf(state).toLowerCase()],
        grudge: state.seats[seat].grudge,
        spotted: Boolean(pending.tell) && chance('spot') < LONG_TABLE_BASE_TELL_OBSERVE,
        nervous: pending.nervous,
        doubtReduce: pilotClaims ? state.second?.modifiers.doubtReduce ?? 0 : 0
      };
      if (brain.doubts(view, chance)) doubt(state, seat);
      else accept(state, seat);
      continue;
    }
    if (state.turn === LONG_TABLE_SEATS) {
      if (round < LONG_TABLE_HAND_SIZE) {
        openRound(state, round + 1);
        continue;
      }
      state.status = 'FINISHED';
      state.endedAtMs = atMs;
      emit(state, 'END', { lines: state.regulars.flatMap((_, seat) => say(state, seat, (lines) => lines.close)) });
      return undefined;
    }
    const seat = (leadSeat(state) + state.turn) % LONG_TABLE_SEATS;
    if (isPilot(state, seat)) return ask(state, 'PLAY', atMs);
    const view = {
      regular: state.regulars[seat],
      seat,
      hand: structuredClone(state.hands[seat]),
      target: targetOf(state),
      round,
      turn: state.turn,
      score: state.seats[seat].score,
      otherScores: state.seats.filter((_, other) => other !== seat).map((entry) => entry.score),
      lastSuccess: state.seats[seat].lastSuccess
    };
    lay(state, seat, brain.play(view, (name) => draw(`${name}:${round}:${seat}`)), tools);
  }
}

/**
 * Deals `deal` (dealHand) to `regulars` (one regular id a seat, null for the pilot's) with the pilot's `second`
 * (`{ view, modifiers }` or null) and plays on to the first decision. Returns `{ state, steps }`.
 */
export function startHand({ regulars, second = null, deal, nowMs }, tools) {
  const state = {
    status: 'RUNNING',
    regulars: [...regulars],
    second,
    lead: deal.lead,
    targets: [...deal.targets],
    hands: deal.hands.map((cards) => cards.map((sign, index) => ({ no: index + 1, sign }))),
    seats: regulars.map(() => ({ score: 0, catches: 0, lastSuccess: null, grudge: null })),
    flipped: { sun: 0, gate: 0, key: 0, lamp: 0, blank: 0 },
    round: 0,
    turn: 0,
    pending: null,
    decision: null,
    askedStep: 0,
    moves: [],
    steps: [],
    endedAtMs: null
  };
  emit(state, 'DEAL', { lines: regulars.flatMap((_, seat) => say(state, seat, (lines) => lines.greeting)) });
  openRound(state, 1);
  proceed(state, nowMs, tools);
  return { state, steps: state.steps };
}

// Carries out `move` for the pending decision at `atMs`, which the caller has checked is legal.
function carryOut(state, move, atMs, tools, timedOut) {
  const { no, kind } = state.decision;
  state.decision = null;
  // Recorded before playing on, so the next decision takes the next number.
  const record = { no, kind, timedOut };
  state.moves.push(record);
  if (kind === 'PLAY') {
    Object.assign(record, { cardNo: move.cardNo, claim: move.claim });
    record.stepNo = lay(state, state.regulars.indexOf(null), { ...move, tell: null }, tools, { timedOut });
  } else {
    record.doubt = move.doubt;
    const seat = state.regulars.indexOf(null);
    record.stepNo = move.doubt ? doubt(state, seat) : accept(state, seat, timedOut);
  }
  proceed(state, atMs, tools);
}

/**
 * How `move` (`{ kind: 'PLAY', decisionNo, cardNo, claim }` or `{ kind: 'ANSWER', decisionNo, doubt }`) stands against
 * `state`, which has had its deadlines run: `{ result, fromStep }`, the result named as in LongTableActionResult without
 * its prefix. `fromStep`, where set, is the first step the answer carries.
 */
export function checkMove(state, move) {
  const prior = state.moves.find((entry) => entry.no === move.decisionNo);
  const same = prior && !prior.timedOut && prior.kind === move.kind
    && (move.kind === 'PLAY' ? prior.cardNo === move.cardNo && prior.claim === move.claim : prior.doubt === move.doubt);
  if (same) return { result: 'ALREADY_APPLIED', fromStep: prior.stepNo };
  if (state.status !== 'RUNNING') return { result: 'HAND_OVER' };
  if (state.decision.no !== move.decisionNo) return { result: 'DECISION_CLOSED', fromStep: prior?.stepNo };
  if (state.decision.kind !== move.kind) return { result: 'WRONG_MOVE' };
  if (move.kind === 'PLAY' && !state.hands[state.regulars.indexOf(null)].some((card) => card.no === move.cardNo)) {
    return { result: 'CARD_NOT_HELD' };
  }
  return { result: 'OK' };
}

/** Applies a `move` checkMove answered OK for. Returns `{ state, steps }`, the steps from the one that carries it out. */
export function applyMove(state, move, nowMs, tools) {
  const next = structuredClone(state);
  const from = next.steps.length;
  carryOut(next, move, nowMs, tools, false);
  return { state: next, steps: next.steps.slice(from) };
}

// What the server plays for a pilot who did not move in time.
function timedOutMove(state) {
  if (state.decision.kind === 'ANSWER') return { doubt: false };
  const hand = state.hands[state.regulars.indexOf(null)];
  const card = hand.find((entry) => entry.sign === LONG_TABLE_BLANK)
    ?? hand.find((entry) => entry.sign !== targetOf(state))
    ?? hand[0];
  return { cardNo: card.no, claim: false };
}

/** Carries out every deadline that has passed by `nowMs`, each at its own time. Returns `{ state, steps }`. */
export function runDeadlines(state, nowMs, tools) {
  const next = structuredClone(state);
  const from = next.steps.length;
  while (next.status === 'RUNNING' && nowMs >= next.decision.deadlineMs) {
    carryOut(next, timedOutMove(next), next.decision.deadlineMs, tools, true);
  }
  return { state: next, steps: next.steps.slice(from) };
}

/** The running `state` left by the pilot at `nowMs`: no more steps, and no prize. */
export function leaveHand(state, nowMs) {
  return { ...structuredClone(state), status: 'LEFT', decision: null, pending: null, endedAtMs: nowMs };
}

// --- The result ------------------------------------------------------------------------------------------

const ahead = (a, b) => a.score > b.score || (a.score === b.score && a.catches > b.catches);

/** All four finishes, best first (LongTableStanding). Places go by score, then catches; seats still level share one. */
export function standingsOf(state) {
  return state.seats
    .map(({ score, catches }, seat) => ({ seat, place: 1 + state.seats.filter((other) => ahead(other, { score, catches })).length, score, catches }))
    .sort((a, b) => a.place - b.place || a.seat - b.seat);
}

/** What the finished hand gives `seat`: `{ place, tied, prize_credits, standings }`. */
export function resultOf(state, seat = state.regulars.indexOf(null)) {
  const standings = standingsOf(state);
  const { place } = standings.find((entry) => entry.seat === seat);
  const level = standings.filter((entry) => entry.place === place).length;
  let prize = 0;
  if (place === 1) {
    prize = level > 1 ? Math.floor((LONG_TABLE_PRIZE_FIRST_CREDITS + LONG_TABLE_PRIZE_SECOND_CREDITS) / level) : LONG_TABLE_PRIZE_FIRST_CREDITS;
  } else if (place === 2) {
    prize = Math.floor(LONG_TABLE_PRIZE_SECOND_CREDITS / level);
  }
  return { place, tied: level > 1, prize_credits: prize, standings };
}

const credits = (value) => value.toLocaleString('en-US');
const PLACE_WORDS = { 1: 'first place', 2: 'second place' };

/** The house's word on a result: `{ status, place, tied, prize, paid }`, `roll` choosing among the wordings. */
export function stewardLine({ status, place, tied, prize, paid }, roll) {
  let lines;
  if (status === 'LEFT') lines = LONG_TABLE_RESULT_LINES.left;
  else if (prize === 0) lines = LONG_TABLE_RESULT_LINES.loss;
  else if (paid === 0) lines = LONG_TABLE_RESULT_LINES.nothing;
  else if (paid < prize) lines = LONG_TABLE_RESULT_LINES.cut;
  else if (tied) lines = place === 1 ? LONG_TABLE_RESULT_LINES.sharedFirst : LONG_TABLE_RESULT_LINES.sharedSecond;
  else lines = place === 1 ? LONG_TABLE_RESULT_LINES.first : LONG_TABLE_RESULT_LINES.second;
  const words = tied ? `A shared ${PLACE_WORDS[place]}` : PLACE_WORDS[place];
  return pick(lines, roll)
    .replace('{place}', words && words[0].toUpperCase() + words.slice(1))
    .replace('{prize}', credits(prize))
    .replace('{credits}', credits(paid));
}
