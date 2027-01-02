// The rules of the Long Table (src/lib/long-table-game.js) on rigged deals: no server and no database.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { LONG_TABLE_REGULARS } from '../src/config/long-table.js';
import {
  applyMove, checkMove, dealHand, habitBrain, leaveHand, resultOf, runDeadlines, secondEffects, secondModifiers,
  startHand, stewardLine
} from '../src/lib/long-table-game.js';

const REGULARS = [null, 'R01', 'R02', 'R03'];
// Seat 0 holds one of each sign and two blanks; every regular holds two Sun cards first.
const DEAL = {
  lead: 0,
  targets: ['SUN', 'SUN', 'SUN', 'SUN', 'SUN', 'SUN'],
  hands: [
    ['SUN', 'GATE', 'KEY', 'LAMP', 'BLANK', 'BLANK'],
    ['SUN', 'GATE', 'KEY', 'LAMP', 'BLANK', 'BLANK'],
    ['GATE', 'SUN', 'KEY', 'LAMP', 'BLANK', 'BLANK'],
    ['KEY', 'SUN', 'GATE', 'LAMP', 'BLANK', 'BLANK']
  ]
};
const NOW = 1_000_000;

// Computer seats that lay their lowest card, claim and doubt only when told to.
const scripted = ({ claims = () => false, doubts = () => false, tell = null } = {}) => ({
  play: (view) => ({ cardNo: view.hand[0].no, claim: claims(view), tell }),
  doubts: (view) => doubts(view)
});
const toolsOf = (brain, draw = () => 0.99) => ({ brain, draw });
const start = (tools, options = {}) => startHand({ regulars: REGULARS, deal: DEAL, nowMs: NOW, ...options }, tools).state;
const play = (state, cardNo, claim, tools, nowMs = NOW) => {
  const move = { kind: 'PLAY', decisionNo: state.decision.no, cardNo, claim };
  assert.equal(checkMove(state, move).result, 'OK');
  return applyMove(state, move, nowMs, tools);
};
const answer = (state, doubt, tools, nowMs = NOW) => {
  const move = { kind: 'ANSWER', decisionNo: state.decision.no, doubt };
  assert.equal(checkMove(state, move).result, 'OK');
  return applyMove(state, move, nowMs, tools);
};
const kinds = (steps) => steps.map((step) => `${step.kind.replace('LONG_TABLE_STEP_KIND_', '')} ${step.seat}`);
const scores = (state) => state.seats.map((seat) => seat.score);

describe('the deal', () => {
  test('is six cards a seat from thirty-two, with a lead and six called signs', () => {
    let n = 0;
    const deal = dealHand(() => ((n += 7) % 32) / 32);
    assert.deepEqual(deal.hands.map((hand) => hand.length), [6, 6, 6, 6]);
    assert.ok(deal.lead >= 0 && deal.lead < 4);
    assert.equal(deal.targets.length, 6);
    assert.ok(deal.targets.every((sign) => ['SUN', 'GATE', 'KEY', 'LAMP'].includes(sign)));
    const dealt = deal.hands.flat();
    for (const [sign, count] of [['SUN', 6], ['GATE', 6], ['KEY', 6], ['LAMP', 6], ['BLANK', 8]]) {
      assert.ok(dealt.filter((card) => card === sign).length <= count, sign);
    }
  });
});

describe('a round', () => {
  test('opens with the greetings and asks the pilot, who has the limit and the time the steps take', () => {
    const state = start(toolsOf(scripted()));
    assert.deepEqual(kinds(state.steps), ['DEAL 0', 'ROUND 0']);
    assert.deepEqual(state.steps[0].lines.map((line) => line.seat), [1, 2, 3]);
    assert.deepEqual([state.decision.kind, state.decision.no, state.decision.deadlineMs], ['PLAY', 1, NOW + 20_000 + 2 * 1500]);
  });

  test('scores a claim nobody doubted, and moves the lead clockwise', () => {
    const tools = toolsOf(scripted());
    const { state, steps } = play(start(tools), 2, true, tools);
    assert.deepEqual(kinds(steps), [
      'CLAIM 0', 'ACCEPT 1', 'ACCEPT 2', 'ACCEPT 3', 'STAND 0', 'YIELD 1', 'YIELD 2', 'YIELD 3', 'ROUND 1', 'YIELD 1', 'YIELD 2', 'YIELD 3'
    ]);
    assert.deepEqual(scores(state), [3, 0, 0, 0], 'a bluff nobody doubted scores');
    assert.deepEqual(state.flipped, { sun: 0, gate: 0, key: 0, lamp: 0, blank: 0 });
    assert.equal(state.round, 2);
    assert.equal(state.decision.deadlineMs, NOW + 20_000 + steps.length * 1500);
    assert.deepEqual(steps.map((step) => step.step_no), steps.map((_, index) => index + 3));
  });

  test('a true claim keeps its points and costs the doubter, and the first doubt ends the check', () => {
    const tools = toolsOf(scripted({ doubts: (view) => view.claimer === 0 && view.seat === 2 }));
    const { state, steps } = play(start(tools), 1, true, tools);
    assert.deepEqual(kinds(steps).slice(0, 3), ['CLAIM 0', 'ACCEPT 1', 'DOUBT 2']);
    const doubted = steps[2];
    assert.deepEqual([doubted.claimer_seat, doubted.revealed_sign, doubted.claim_was_true], [0, 'LONG_TABLE_SIGN_SUN', true]);
    assert.equal(doubted.lines[0].seat, 2);
    assert.deepEqual(scores(state), [3, 0, -2, 0]);
    assert.equal(state.flipped.sun, 1);
  });

  test('a caught bluff scores nothing and pays the catcher', () => {
    const tools = toolsOf(scripted({ doubts: (view) => view.claimer === 0 && view.seat === 1 }));
    const { state, steps } = play(start(tools), 2, true, tools);
    assert.deepEqual([steps[1].claim_was_true, steps[1].revealed_sign], [false, 'LONG_TABLE_SIGN_GATE']);
    assert.deepEqual(scores(state), [0, 2, 0, 0]);
    assert.equal(state.seats[1].catches, 1);
  });

  test('asks the pilot only when their turn to doubt comes', () => {
    const claims = (view) => view.seat === 1;
    const quiet = toolsOf(scripted({ claims }));
    const asked = play(start(quiet), 2, false, quiet).state;
    assert.deepEqual([asked.decision.kind, asked.decision.claimer, asked.decision.timeLimitMs], ['ANSWER', 1, 12_000]);
    // Seat 2 doubts first: the pilot, who sits after seat 3, is not asked.
    const doubting = toolsOf(scripted({ claims, doubts: (view) => view.seat === 2 }));
    assert.equal(play(start(doubting), 2, false, doubting).state.decision.kind, 'PLAY');
  });

  test('six rounds of twenty-four turns end the hand with the goodbyes', () => {
    const tools = toolsOf(scripted());
    let state = start(tools);
    while (state.status === 'RUNNING') state = play(state, state.hands[0][0].no, true, tools, NOW + state.round).state;
    assert.equal(state.steps.filter((step) => /CLAIM|YIELD/.test(step.kind)).length, 24);
    assert.equal(state.steps.at(-1).kind, 'LONG_TABLE_STEP_KIND_END');
    assert.equal(state.steps.at(-1).target_sign, undefined);
    assert.deepEqual(state.steps.at(-1).lines.map((line) => line.seat), [1, 2, 3]);
    assert.equal(state.endedAtMs, NOW + 6);
    assert.deepEqual(resultOf(state), {
      place: 1, tied: false, prize_credits: 1000,
      standings: [{ seat: 0, place: 1, score: 18, catches: 0 }, ...[1, 2, 3].map((seat) => ({ seat, place: 2, score: 0, catches: 0 }))]
    });
  });
});

describe('places and prizes', () => {
  const finish = (rows) => resultOf({ regulars: REGULARS, seats: rows.map(([score, catches]) => ({ score, catches })) });
  const cases = [
    ['alone first', [[9, 0], [6, 0], [3, 0], [0, 0]], 1, false, 1000],
    ['alone second', [[6, 0], [9, 0], [3, 0], [0, 0]], 2, false, 300],
    ['third', [[3, 0], [9, 0], [6, 0], [0, 0]], 3, false, 0],
    ['second by catches', [[9, 0], [9, 1], [3, 0], [0, 0]], 2, false, 300],
    ['first by catches', [[9, 2], [9, 1], [3, 0], [0, 0]], 1, false, 1000],
    ['two share first', [[9, 1], [9, 1], [3, 0], [0, 0]], 1, true, 650],
    ['three share first', [[9, 1], [9, 1], [9, 1], [0, 0]], 1, true, 433],
    ['all four level', [[0, 0], [0, 0], [0, 0], [0, 0]], 1, true, 325],
    ['two share second', [[6, 0], [9, 0], [6, 0], [0, 0]], 2, true, 150],
    ['three share second', [[6, 0], [9, 0], [6, 0], [6, 0]], 2, true, 100],
    ['behind two who share first', [[3, 0], [9, 0], [9, 0], [0, 0]], 3, false, 0],
    ['below zero', [[-4, 0], [-2, 0], [-6, 0], [-8, 0]], 2, false, 300]
  ];
  for (const [name, rows, place, tied, prize] of cases) {
    test(name, () => {
      const result = finish(rows);
      assert.deepEqual([result.place, result.tied, result.prize_credits], [place, tied, prize]);
    });
  }

  test('the house names what was paid, shared and cut', () => {
    const line = (place, tied, prize, paid) => stewardLine({ status: 'FINISHED', place, tied, prize, paid }, 0);
    assert.match(line(1, false, 1000, 1000), /1,000 credits/);
    assert.match(line(2, false, 300, 300), /300 credits/);
    assert.match(line(1, true, 650, 650), /shared.*650 credits/);
    assert.match(line(2, true, 150, 150), /shared.*150 credits/);
    assert.match(line(1, false, 1000, 500), /First place pays 1,000.*500 credits/);
    assert.match(line(2, true, 150, 0), /A shared second place.*no credits/);
    assert.match(line(3, false, 0, 0), /Nothing owed/);
    assert.match(stewardLine({ status: 'LEFT', place: 0, tied: false, prize: 0, paid: 0 }, 0), /spent for today/);
  });
});

describe('a pilot who does not move in time', () => {
  const yielded = (hand) => {
    const tools = toolsOf(scripted());
    const state = start(tools, { deal: { ...DEAL, hands: [hand, ...DEAL.hands.slice(1)] } });
    const after = runDeadlines(state, state.decision.deadlineMs, tools);
    const [step] = after.steps;
    assert.deepEqual([step.kind, step.seat, step.timed_out], ['LONG_TABLE_STEP_KIND_YIELD', 0, true]);
    return [1, 2, 3, 4, 5, 6].filter((no) => !after.state.hands[0].some((card) => card.no === no));
  };

  test('yields the lowest Blank, else the lowest card off the sign, else the lowest card', () => {
    assert.deepEqual(yielded(DEAL.hands[0]), [5]);
    assert.deepEqual(yielded(['SUN', 'GATE', 'KEY', 'LAMP', 'SUN', 'SUN']), [2]);
    assert.deepEqual(yielded(['SUN', 'SUN', 'SUN', 'SUN', 'SUN', 'SUN']), [1]);
  });

  test('has until the deadline, not a moment after', () => {
    const tools = toolsOf(scripted());
    const state = start(tools);
    assert.deepEqual(runDeadlines(state, state.decision.deadlineMs - 1, tools).steps, []);
  });

  test('lets a claim stand', () => {
    const tools = toolsOf(scripted({ claims: (view) => view.seat === 1 }));
    const asked = play(start(tools), 2, false, tools).state;
    const after = runDeadlines(asked, asked.decision.deadlineMs, tools);
    assert.deepEqual([after.steps[0].kind, after.steps[0].seat, after.steps[0].timed_out], ['LONG_TABLE_STEP_KIND_ACCEPT', 0, true]);
    assert.equal(after.state.seats[1].score, asked.seats[1].score + 3);
  });

  test('is played for to the end, each deadline from the one before', () => {
    const tools = toolsOf(scripted());
    const state = start(tools);
    const { state: done } = runDeadlines(state, NOW + 86_400_000, tools);
    assert.equal(done.status, 'FINISHED');
    assert.equal(done.moves.length, 6);
    assert.ok(done.moves.every((move) => move.timedOut));
    assert.ok(done.endedAtMs > state.decision.deadlineMs && done.endedAtMs < NOW + 300_000, String(done.endedAtMs));
  });
});

describe('a move', () => {
  const tools = toolsOf(scripted());
  const first = { kind: 'PLAY', decisionNo: 1, cardNo: 2, claim: true };
  const state = start(tools);
  const after = applyMove(state, first, NOW, tools).state;

  test('counts once, and another choice for its number is closed', () => {
    assert.deepEqual(checkMove(after, first), { result: 'ALREADY_APPLIED', fromStep: 3 });
    assert.deepEqual(checkMove(after, { ...first, claim: false }), { result: 'DECISION_CLOSED', fromStep: 3 });
    assert.deepEqual(checkMove(after, { ...first, cardNo: 3 }), { result: 'DECISION_CLOSED', fromStep: 3 });
    assert.deepEqual(checkMove(after, { ...first, decisionNo: 9 }), { result: 'DECISION_CLOSED', fromStep: undefined });
  });

  test('is closed once the server took it, even the choice the server made', () => {
    const late = runDeadlines(state, state.decision.deadlineMs, tools).state;
    assert.deepEqual(checkMove(late, { kind: 'PLAY', decisionNo: 1, cardNo: 5, claim: false }), { result: 'DECISION_CLOSED', fromStep: 3 });
  });

  test('must be of the kind asked and of a card held', () => {
    assert.equal(checkMove(after, { kind: 'ANSWER', decisionNo: 2, doubt: true }).result, 'WRONG_MOVE');
    assert.equal(checkMove(after, { kind: 'PLAY', decisionNo: 2, cardNo: 2, claim: false }).result, 'CARD_NOT_HELD');
  });

  test('changes nothing it was given', () => {
    assert.deepEqual(state, start(tools));
  });

  test('leaving ends the hand with no more to answer, and the move before it still counts once', () => {
    const left = leaveHand(after, NOW + 5);
    assert.deepEqual([left.status, left.decision, left.endedAtMs, left.steps.length], ['LEFT', null, NOW + 5, after.steps.length]);
    assert.equal(checkMove(left, first).result, 'ALREADY_APPLIED');
    assert.equal(checkMove(left, { ...first, claim: false }).result, 'HAND_OVER');
  });
});

describe('a second', () => {
  const member = (crewClass, quirkId, rank = 'MASTER') => secondModifiers({ crewClass, rank, quirkId }, { classMult: 1, quirkMult: 1 });
  const seated = (modifiers) => ({ view: { name: 'Ansa' }, modifiers });

  test('does what their class and quirk give, and no more than the caps', () => {
    assert.deepEqual(secondEffects(member('CHEF', 'Q01')), []);
    assert.deepEqual(secondEffects(member('CHEF', 'Q04')), ['READS_TELLS', 'SKIPS_FALSE_TELLS']);
    assert.deepEqual(secondEffects(member('CHEF', 'Q13')), ['READS_TELLS', 'SOFTENS_DOUBTS']);
    assert.deepEqual(secondEffects(member('CHEF', 'Q08')), ['GIVES_PILOT_AWAY']);
    assert.deepEqual(secondEffects(member('SMUGGLER', 'Q01')), ['SOFTENS_DOUBTS']);
    assert.deepEqual(secondEffects(member('COMMS_OFFICER', 'Q01')), ['READS_TELLS', 'SKIPS_FALSE_TELLS']);
    for (const crewClass of ['DOCTOR', 'SCIENCE', 'QUARTERMASTER']) assert.deepEqual(secondEffects(member(crewClass, 'Q01')), ['READS_TELLS']);
    assert.deepEqual([member('COMMS_OFFICER', 'Q04').tell,member('SMUGGLER', 'Q13').doubtReduce], [0.2, 0.04]);
    const mutinous = secondModifiers({ crewClass: 'DIPLOMAT', rank: 'MASTER', quirkId: 'Q08' }, { classMult: 0, quirkMult: 0 });
    assert.deepEqual(secondEffects(mutinous), ['GIVES_PILOT_AWAY'], 'a flinch needs no morale');
  });

  // The cue on the first regular's claim, with every observation roll at `spot` and every ignore roll at `ignore`.
  const cue = (tell, second, { spot = 0, ignore = 0.99 } = {}) => {
    const draw = (key) => (key.startsWith('spot') ? spot : key.startsWith('ignore') ? ignore : 0.99);
    const tools = toolsOf(scripted({ claims: (view) => view.seat === 1, tell }), draw);
    const state = start(tools, { second });
    return play(state, 2, false, tools).steps.find((step) => step.kind === 'LONG_TABLE_STEP_KIND_CLAIM').tell_cue;
  };

  test('who reads tells notices more of them', () => {
    assert.equal(cue('BLUFF', null, { spot: 0.4 }), undefined);
    assert.match(cue('BLUFF', seated(member('CHEF', 'Q04')), { spot: 0.4 }), /Kaito spins/);
    assert.match(cue('BLUFF', null, { spot: 0.34 }), /Kaito spins/);
  });

  test('who sees through fidgets hides some empty ones, and no true one', () => {
    const cool = seated(member('CHEF', 'Q04'));
    assert.match(cue('FALSE', null, { ignore: 0.2 }), /Kaito spins/);
    assert.equal(cue('FALSE', cool, { ignore: 0.2 }), undefined);
    assert.match(cue('BLUFF', cool, { ignore: 0.2 }), /Kaito spins/);
  });

  // What a regular is shown when asked about the pilot's claim of `cardNo`.
  const asked = (second, cardNo) => {
    let seen;
    const tools = toolsOf(scripted({ doubts: (view) => { seen ??= view; return false; } }), () => 0.1);
    const { steps } = play(start(tools, { second }), cardNo, true, tools);
    return { view: seen, claim: steps[0] };
  };

  test('who softens doubts takes from the regulars\' doubt of the pilot', () => {
    assert.equal(asked(seated(member('CHEF', 'Q13')), 2).view.doubtReduce, 0.02);
    assert.equal(asked(null, 2).view.doubtReduce, 0);
  });

  test('who gives the pilot away flinches on a bluff alone', () => {
    const nervous = seated(member('CHEF', 'Q08'));
    const bluff = asked(nervous, 2);
    assert.match(bluff.claim.nervous_cue, /Ansa/);
    assert.equal(bluff.view.nervous, true);
    const honest = asked(nervous, 1);
    assert.equal(honest.claim.nervous_cue, undefined);
    assert.equal(honest.view.nervous, false);
  });

  test('moves a regular\'s doubt by what the effects say', () => {
    // Kaito doubts 12 times in 100.
    const doubts = (roll, change = {}) => habitBrain.doubts({
      regular: 'R01', seat: 1, claimer: 0, offset: 1, hand: [], target: 'SUN', round: 1, flippedTarget: 0,
      grudge: null, spotted: false, nervous: false, doubtReduce: 0, ...change
    }, () => roll);
    assert.equal(doubts(0.11), true);
    assert.equal(doubts(0.11, { doubtReduce: 0.02 }), false);
    assert.equal(doubts(0.27, { nervous: true }), true);
    assert.equal(doubts(0.79, { flippedTarget: 6 }), true, 'no card left could make it true');
  });
});

describe('the regulars', () => {
  // A hand's draws, the same for the same seed.
  const seeded = (seed) => (key) => createHash('sha256').update(`${seed}:${key}`).digest().readUInt32BE(0) / 2 ** 32;

  test('none wins more than 45 % or fewer than 10 % of the hands they sit in', () => {
    const sat = new Map();
    const won = new Map();
    for (let hand = 0; hand < 4000; hand += 1) {
      const draw = seeded(hand);
      const pool = LONG_TABLE_REGULARS.map((regular) => regular.id);
      const regulars = [0, 1, 2, 3].map((seat) => pool.splice(Math.floor(draw(`seat:${seat}`) * pool.length), 1)[0]);
      const { state } = startHand({ regulars, deal: dealHand(draw), nowMs: NOW }, { draw, brain: habitBrain });
      assert.equal(state.status, 'FINISHED');
      const winners = regulars.filter((_, seat) => resultOf(state, seat).place === 1);
      for (const id of regulars) sat.set(id, (sat.get(id) ?? 0) + 1);
      for (const id of winners) won.set(id, (won.get(id) ?? 0) + 1 / winners.length);
    }
    assert.equal(sat.size, 12);
    for (const [id, hands] of sat) {
      const share = won.get(id) / hands;
      assert.ok(share >= 0.1 && share <= 0.45, `${id} wins ${(share * 100).toFixed(1)} % of ${hands} hands`);
    }
  });
});
