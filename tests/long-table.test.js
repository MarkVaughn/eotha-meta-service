// The Long Table's routes (src/routes/game/long-table.js), with the deal, the regulars and the clock set by the test
// through longTableHouse.
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addCrew, app, call, closeApp, credits, dockedReceipt, json, newPilot, setCredits } from './helpers.js';
import { buyCasinoBerth, casinoReceipt } from './casino-helpers.js';
import { longTableHouse, weeklyRegulars } from '../src/lib/long-table.js';

before(async () => { await app.ready(); });
after(closeApp);

const house = { ...longTableHouse };
afterEach(() => Object.assign(longTableHouse, house));

const DAY_MS = 86_400_000;
const ACTION = (name) => `LONG_TABLE_ACTION_RESULT_${name}`;

// Seat 0 holds one of each sign and two blanks. Every round calls SUN and seat 0 leads the first.
const HANDS = [
  ['SUN', 'GATE', 'KEY', 'LAMP', 'BLANK', 'BLANK'],
  ['SUN', 'GATE', 'KEY', 'LAMP', 'BLANK', 'BLANK'],
  ['GATE', 'SUN', 'KEY', 'LAMP', 'BLANK', 'BLANK'],
  ['KEY', 'SUN', 'GATE', 'LAMP', 'BLANK', 'BLANK']
];
const deal = (hands = HANDS) => () => structuredClone({ lead: 0, targets: Array(6).fill('SUN'), hands });
const scripted = ({ claims = () => false, doubts = () => false, tell = null } = {}) => ({
  play: (view) => ({ cardNo: view.hand[0].no, claim: claims(view), tell }),
  doubts: (view) => doubts(view)
});
// A rigged table: the regulars lay their lowest card and, unless told otherwise, never claim or doubt.
const rig = (brain = scripted()) => Object.assign(longTableHouse, { deal: deal(), brain });
const at = (ms) => { longTableHouse.now = () => ms; };

// A pilot docked at the casino `stationId` with the docking fee paid and `balance` credits.
async function docked(balance = 1000, stationId = randomUUID()) {
  const pilot = await newPilot('Table');
  await setCredits(pilot, 500);
  const berth = await buyCasinoBerth(pilot, stationId);
  assert.equal(berth.statusCode, 200, berth.body);
  await setCredits(pilot, balance);
  return { pilot, stationId, receipt: () => casinoReceipt(pilot, stationId) };
}

const post = async (pilot, url, payload) => {
  const res = await call(pilot, 'POST', url, payload);
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
};
const info = ({ pilot, receipt }) => post(pilot, '/game/casino/table', { dockedReceipt: receipt() });
const sit = ({ pilot, receipt }, secondCrewId) => post(pilot, '/game/casino/table/sit', { dockedReceipt: receipt(), ...(secondCrewId && { secondCrewId }) });
const look = async ({ pilot }) => json(await call(pilot, 'GET', '/game/casino/table/hand'));
const play = ({ pilot }, hand, cardNo, claim) =>
  post(pilot, '/game/casino/table/play', { handId: hand.hand_id, decisionNo: hand.decision.decision_no, cardNo, claim });
const answer = ({ pilot }, hand, doubt) =>
  post(pilot, '/game/casino/table/answer', { handId: hand.hand_id, decisionNo: hand.decision.decision_no, doubt });
const leave = ({ pilot }, handId) => post(pilot, '/game/casino/table/leave', { handId });
// Claims every card in turn until the hand is over.
async function playOut(table, response) {
  let { hand } = response;
  let last = response;
  while (hand.status === 'LONG_TABLE_HAND_STATUS_RUNNING') {
    last = hand.decision.kind === 'LONG_TABLE_DECISION_KIND_PLAY'
      ? await play(table, hand, hand.cards[0].card_no, true)
      : await answer(table, hand, false);
    assert.equal(last.result, ACTION('OK'));
    ({ hand } = last);
  }
  return last;
}
const paidOn = async ({ pilot }, ms) =>
  (await app.prisma.casinoPrizeDay.findUnique({ where: { playerId_day: { playerId: pilot.id, day: Math.floor(ms / DAY_MS) } } }))?.paidCredits ?? 0;

describe('before sitting down', () => {
  test('shows the week\'s three regulars, the prizes, the crew who may come and the rules', async () => {
    const table = await docked();
    const charming = await addCrew(table.pilot, { name: 'Ilse', quirkId: 'Q13', morale: 70 });
    const detained = await addCrew(table.pilot, { detainedUntil: new Date(Date.now() + DAY_MS) });
    const hurt = await addCrew(table.pilot, { traumaUntil: new Date(Date.now() + DAY_MS) });
    const resigned = await addCrew(table.pilot, { morale: 0 });
    const seen = await info(table);
    assert.deepEqual(seen.regulars.map((regular) => regular.regular_id), weeklyRegulars(table.stationId, Date.now()).regulars);
    assert.deepEqual(
      [seen.table_used_today, seen.hand_running, seen.first_prize_credits, seen.second_prize_credits, seen.daily_prize_left_credits],
      [false, false, 1000, 300, 5000]
    );
    assert.deepEqual(seen.seconds.map((second) => second.crew_id), [charming.id]);
    assert.ok(!seen.seconds.some((second) => [detained.id, hurt.id, resigned.id].includes(second.crew_id)));
    assert.deepEqual(seen.seconds[0].effects, ['LONG_TABLE_SECOND_EFFECT_READS_TELLS', 'LONG_TABLE_SECOND_EFFECT_SOFTENS_DOUBTS']);
    assert.deepEqual(seen.seconds[0].effect_texts, ['Notices more of the regulars\' habits.', 'Makes your claims easier to believe.']);
    assert.match(seen.rules_text, /thirty-two-card deck/);
    assert.match(seen.steward_line, /^Table Steward:/);
  });

  test('is shown only at a casino', async () => {
    const pilot = await newPilot('Table');
    for (const url of ['/game/casino/table', '/game/casino/table/sit']) {
      const res = await call(pilot, 'POST', url, { dockedReceipt: dockedReceipt(pilot) });
      assert.equal(res.statusCode, 403, res.body);
      assert.equal(json(res).code, 'docked_receipt_invalid');
    }
    assert.equal((await look({ pilot })).result, ACTION('NO_HAND'));
  });

  test('the regulars change on Monday at 00:00 UTC, and are the casino\'s own', () => {
    const station = '11111111-2222-4333-8444-555555555555';
    const monday = Date.UTC(2027, 0, 4);
    const week = weeklyRegulars(station, monday);
    assert.deepEqual(weeklyRegulars(station.toUpperCase(), monday + 7 * DAY_MS - 1), week);
    assert.equal(week.nextAtMs, monday + 7 * DAY_MS);
    assert.equal(weeklyRegulars(station, monday - 1).nextAtMs, monday);
    assert.equal(new Set(week.regulars).size, 3);
    const trios = (ids) => new Set(ids.map(String)).size;
    assert.ok(trios([0, 1, 2, 3, 4].map((n) => weeklyRegulars(station, monday + n * 7 * DAY_MS).regulars)) > 1);
    assert.ok(trios([0, 1, 2, 3, 4].map((n) => weeklyRegulars(`station-${n}`, monday).regulars)) > 1);
  });
});

describe('sitting down', () => {
  test('deals once a day, whatever is sent twice', async () => {
    rig();
    const table = await docked();
    const nowMs = Date.now();
    at(nowMs);
    const both = await Promise.all([sit(table), sit(table)]);
    assert.deepEqual(both.map((response) => response.result).sort(), [ACTION('ALREADY_APPLIED'), ACTION('OK')]);
    assert.equal(both[0].hand.hand_id, both[1].hand.hand_id);
    assert.deepEqual(both[0].steps, both[1].steps);
    const { hand } = both[0];
    assert.deepEqual(hand.cards.map((card) => card.card_no), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(hand.seats.map((seat) => seat.cards_left), [6, 6, 6, 6]);
    // The limit, and the time the deal's two steps take to be shown.
    assert.deepEqual([hand.decision.time_limit_ms, hand.decision.time_left_ms, hand.decision.deadline_ms], [20_000, 23_000, nowMs + 23_000]);
    assert.equal((await info(table)).hand_running, true);

    assert.equal((await leave(table, hand.hand_id)).result, ACTION('OK'));
    const used = await sit(table);
    assert.deepEqual([used.result, used.hand.hand_id, used.steps], [ACTION('TABLE_USED'), hand.hand_id, []]);
    assert.equal((await info(table)).table_used_today, true);

    at(nowMs + DAY_MS);
    const next = await sit(table);
    assert.equal(next.result, ACTION('OK'));
    assert.notEqual(next.hand.hand_id, hand.hand_id);
  });

  test('refuses a second who may not come, using nothing', async () => {
    const table = await docked();
    const detained = await addCrew(table.pilot, { detainedUntil: new Date(Date.now() + DAY_MS) });
    const resigned = await addCrew(table.pilot, { morale: 0 });
    for (const id of [detained.id, resigned.id, randomUUID()]) {
      const refused = await sit(table, id);
      assert.deepEqual([refused.result, refused.hand], [ACTION('SECOND_UNAVAILABLE'), undefined]);
    }
    assert.equal((await info(table)).table_used_today, false);
  });

  test('brings the second to the hand', async () => {
    rig(scripted({ claims: (view) => view.seat === 1, tell: 'BLUFF' }));
    longTableHouse.draws = () => () => 0.1;
    const table = await docked();
    const nervous = await addCrew(table.pilot, { name: 'Ansa', quirkId: 'Q08' });
    const dealt = await sit(table, nervous.id);
    assert.deepEqual(dealt.hand.second.effects, ['LONG_TABLE_SECOND_EFFECT_GIVES_PILOT_AWAY']);
    const moved = await play(table, dealt.hand, 2, true);
    assert.match(moved.steps[0].nervous_cue, /Ansa/);
    assert.ok(moved.steps.some((step) => step.tell_cue));
  });
});

describe('the hand', () => {
  test('is played to the end and the winner is paid once', async () => {
    rig();
    const table = await docked(1000);
    const done = await playOut(table, await sit(table));
    assert.equal(done.hand.status, 'LONG_TABLE_HAND_STATUS_FINISHED');
    assert.deepEqual(done.hand.cards, []);
    assert.equal(done.hand.decision, undefined);
    const { result } = done.hand;
    assert.deepEqual([result.place, result.tied, result.prize_credits, result.paid_credits], [1, false, 1000, 1000]);
    assert.deepEqual(result.standings.map((standing) => standing.place), [1, 2, 2, 2]);
    assert.match(result.steward_line, /1,000/);
    assert.equal(done.terms.daily_prize_paid_credits, 1000);
    await look(table);
    assert.equal(await credits(table.pilot), 2000);
    assert.equal(await app.prisma.creditLedger.count({ where: { playerId: table.pilot.id, reason: 'CASINO_TABLE_PRIZE' } }), 1);
    assert.equal((await leave(table, done.hand.hand_id)).result, ACTION('HAND_OVER'));
  });

  test('counts a move sent twice once, and closes the decision against another', async () => {
    rig();
    const table = await docked();
    const { hand } = await sit(table);
    const both = await Promise.all([play(table, hand, 1, true), play(table, hand, 1, true)]);
    assert.deepEqual(both.map((response) => response.result).sort(), [ACTION('ALREADY_APPLIED'), ACTION('OK')]);
    assert.deepEqual(both[0].steps, both[1].steps);
    assert.equal(both[0].steps[0].kind, 'LONG_TABLE_STEP_KIND_CLAIM');
    assert.equal(both[0].steps.at(-1).step_no, both[0].hand.last_step_no);
    assert.equal(both[0].hand.seats[0].score, 3);

    const other = await play(table, hand, 2, true);
    assert.deepEqual([other.result, other.steps], [ACTION('DECISION_CLOSED'), both[0].steps]);
    assert.equal(other.hand.seats[0].score, 3);
  });

  test('takes one of two different moves sent at once', async () => {
    rig();
    const table = await docked();
    const { hand } = await sit(table);
    const both = await Promise.all([play(table, hand, 1, true), play(table, hand, 2, false)]);
    assert.deepEqual(both.map((response) => response.result).sort(), [ACTION('DECISION_CLOSED'), ACTION('OK')]);
    assert.equal(both[0].hand.cards.length, 5);
  });

  test('refuses a move it did not ask for', async () => {
    rig(scripted({ claims: (view) => view.seat === 1 && view.round === 1 }));
    const table = await docked();
    const none = await leave(table, randomUUID());
    assert.deepEqual([none.result, none.hand], [ACTION('NO_HAND'), undefined]);
    const { hand } = await sit(table);
    const wrong = await answer(table, hand, true);
    assert.deepEqual([wrong.result, wrong.steps], [ACTION('WRONG_MOVE'), []]);
    assert.equal((await play(table, { ...hand, hand_id: randomUUID() }, 1, true)).result, ACTION('NO_HAND'));
    const asked = (await play(table, hand, 2, false)).hand;
    assert.deepEqual([asked.decision.kind, asked.decision.claimer_seat, asked.decision.time_limit_ms], ['LONG_TABLE_DECISION_KIND_ANSWER', 1, 12_000]);
    assert.equal((await play(table, asked, 1, false)).result, ACTION('WRONG_MOVE'));
    const doubted = await answer(table, asked, true);
    assert.deepEqual(
      [doubted.steps[0].kind, doubted.steps[0].revealed_sign, doubted.steps[0].claim_was_true],
      ['LONG_TABLE_STEP_KIND_DOUBT', 'LONG_TABLE_SIGN_SUN', true]
    );
    assert.equal(doubted.hand.flipped.sun, 1);
    assert.equal((await play(table, doubted.hand, 2, false)).result, ACTION('CARD_NOT_HELD'));
    assert.equal((await answer(table, asked, true)).result, ACTION('ALREADY_APPLIED'));
  });

  test('left early pays nothing and keeps the table used', async () => {
    rig();
    const table = await docked(1000);
    const moved = await play(table, (await sit(table)).hand, 1, true);
    const left = await leave(table, moved.hand.hand_id);
    assert.deepEqual([left.result, left.steps, left.hand.status], [ACTION('OK'), [], 'LONG_TABLE_HAND_STATUS_LEFT']);
    assert.deepEqual(left.hand.cards, []);
    const { result } = left.hand;
    assert.deepEqual([result.place, result.prize_credits, result.paid_credits, result.standings], [0, 0, 0, []]);
    assert.equal((await leave(table, moved.hand.hand_id)).result, ACTION('ALREADY_APPLIED'));
    assert.equal((await play(table, moved.hand, moved.hand.cards[0].card_no, true)).result, ACTION('HAND_OVER'));
    assert.equal(await credits(table.pilot), 1000);
    assert.equal((await sit(table)).result, ACTION('TABLE_USED'));
  });
});

describe('a deadline', () => {
  test('to play yields for the pilot, and the late move is closed', async () => {
    rig();
    const table = await docked();
    const { hand } = await sit(table);
    at(hand.decision.deadline_ms);
    const late = await play(table, hand, 1, true);
    assert.equal(late.result, ACTION('DECISION_CLOSED'));
    assert.deepEqual([late.steps[0].kind, late.steps[0].timed_out], ['LONG_TABLE_STEP_KIND_YIELD', true]);
    assert.deepEqual(late.hand.cards.map((card) => card.card_no), [1, 2, 3, 4, 6], 'the lowest Blank');
    assert.equal(late.hand.decision.decision_no, 2);
  });

  test('to answer lets the claim stand', async () => {
    rig(scripted({ claims: (view) => view.seat === 1 }));
    const table = await docked();
    const asked = (await play(table, (await sit(table)).hand, 2, false)).hand;
    at(asked.decision.deadline_ms);
    const seen = await look(table);
    const step = seen.steps[asked.last_step_no];
    assert.deepEqual([step.kind, step.seat, step.timed_out], ['LONG_TABLE_STEP_KIND_ACCEPT', 0, true]);
    assert.equal(seen.hand.seats[1].score, 3);
  });

  test('after deadline plays the hand out, and pays on the day it ended when the pilot next asks', async () => {
    rig();
    const table = await docked(0);
    const { hand } = await sit(table);
    at(Date.now() + 3 * DAY_MS);
    const seen = await info(table);
    assert.deepEqual([seen.hand_running, seen.table_used_today], [false, false]);
    const after = await look(table);
    assert.equal(after.hand.hand_id, hand.hand_id);
    assert.equal(after.hand.status, 'LONG_TABLE_HAND_STATUS_FINISHED');
    // Nobody scored: all four are level at first.
    const { result } = after.hand;
    assert.deepEqual([result.place, result.tied, result.prize_credits, result.paid_credits], [1, true, 325, 325]);
    assert.match(result.steward_line, /shared/);
    assert.ok(result.ended_at_ms < hand.decision.deadline_ms + 600_000);
    assert.equal(await paidOn(table, result.ended_at_ms), 325);
    assert.equal(after.terms.daily_prize_paid_credits, 0, 'not today\'s');
    assert.equal(await credits(table.pilot), 325);
  });
});

describe('the day\'s prize limit', () => {
  const winWith = async (alreadyPaid) => {
    rig();
    const table = await docked(1000);
    const nowMs = Date.now();
    at(nowMs);
    await app.prisma.casinoPrizeDay.create({ data: { playerId: table.pilot.id, day: Math.floor(nowMs / DAY_MS), paidCredits: alreadyPaid } });
    const race = await post(table.pilot, '/game/casino/race', { dockedReceipt: table.receipt() });
    assert.equal(race.result, 'CASINO_SERVICE_RESULT_OK');
    assert.equal((await info(table)).daily_prize_left_credits, Math.max(0, 5000 - alreadyPaid - 1000));
    return { table, done: await playOut(table, await sit(table)) };
  };

  test('holds the prize to what is left less the running ticket\'s prize', async () => {
    const { table, done } = await winWith(3500);
    assert.deepEqual([done.hand.result.prize_credits, done.hand.result.paid_credits], [1000, 500]);
    assert.match(done.hand.result.steward_line, /1,000.*500/);
    assert.equal(await credits(table.pilot), 1000 - 250 + 500);
    assert.equal(done.terms.daily_prize_paid_credits, 4000);
  });

  test('still lets the pilot play, and pays nothing', async () => {
    const { table, done } = await winWith(4000);
    assert.equal(done.hand.result.paid_credits, 0);
    assert.match(done.hand.result.steward_line, /no credits/);
    assert.equal(await credits(table.pilot), 750);
  });
});

describe('what is never sent', () => {
  // Every card the other seats hold that nobody will see is dealt differently here: kept are the pilot's hand, the card
  // seat 1 lays in round 1 and the card seat 3 lays in round 2, which are doubted.
  const OTHER = [
    HANDS[0],
    ['SUN', 'BLANK', 'BLANK', 'SUN', 'GATE', 'KEY'],
    ['LAMP', 'KEY', 'SUN', 'BLANK', 'SUN', 'GATE'],
    ['LAMP', 'SUN', 'BLANK', 'KEY', 'SUN', 'SUN']
  ];

  test('two hands that differ only in unseen cards answer with the same bytes', async () => {
    const nowMs = Date.now();
    // Seat 1 claims every turn, seat 2 every other round; the doubted claims are seat 1's first and seat 3's second.
    const brain = scripted({
      claims: (view) => view.seat === 1 || (view.seat === 3 && view.round === 2) || (view.seat === 2 && view.round % 2 === 1),
      doubts: (view) => (view.round === 1 && view.claimer === 1 && view.seat === 2) || (view.round === 2 && view.claimer === 3 && view.seat === 1),
      tell: 'BLUFF'
    });
    const stationId = randomUUID();

    const answers = async (hands) => {
      Object.assign(longTableHouse, { deal: deal(hands), brain, now: () => nowMs, newSeed: () => 'ab'.repeat(32) });
      const table = await docked(1000, stationId);
      const bodies = [];
      const ask = async (url, payload, method = 'POST') => {
        const res = await call(table.pilot, method, url, payload);
        assert.equal(res.statusCode, 200, res.body);
        bodies.push(res.body);
        return json(res);
      };
      await ask('/game/casino/table', { dockedReceipt: table.receipt() });
      let { hand } = await ask('/game/casino/table/sit', { dockedReceipt: table.receipt() });
      while (hand.status === 'LONG_TABLE_HAND_STATUS_RUNNING') {
        const move = { handId: hand.hand_id, decisionNo: hand.decision.decision_no };
        ({ hand } = hand.decision.kind === 'LONG_TABLE_DECISION_KIND_PLAY'
          ? await ask('/game/casino/table/play', { ...move, cardNo: hand.cards[0].card_no, claim: true })
          : await ask('/game/casino/table/answer', { ...move, doubt: false }));
      }
      await ask('/game/casino/table/hand', undefined, 'GET');
      await ask('/game/casino/table', { dockedReceipt: table.receipt() });
      return bodies.map((body) => body.replaceAll(hand.hand_id, 'HAND'));
    };

    const first = await answers(HANDS);
    const second = await answers(OTHER);
    assert.equal(second.length, first.length);
    first.forEach((body, index) => assert.equal(second[index], body, `answer ${index}`));

    const steps = JSON.parse(first.at(-2)).steps;
    assert.equal(steps.filter((step) => step.revealed_sign).length, 2);
    assert.ok(steps.every((step) => (step.revealed_sign !== undefined) === (step.kind === 'LONG_TABLE_STEP_KIND_DOUBT')));
  });
});
