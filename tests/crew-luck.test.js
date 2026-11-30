import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { addCrew, app, call, closeApp, dockedReceipt, json, newPilot, setCredits } from './helpers.js';
import {
  AVERAGE_CREW_LUCK,
  CREW_LUCK_DEVIATION,
  MAX_CREW_LUCK,
  MIN_CREW_LUCK,
  QUIRKS,
  QUIRK_IDS,
  baseLuck,
  effectiveLuck,
  quirkLuck,
  quirkView
} from '../src/config/crew.js';
import { candidateSeed, generateCandidate, generateCrewBoard, rollLuck } from '../src/lib/crew-generator.js';

before(async () => { await app.ready(); });
after(closeApp);

const stationAt = (i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
const board = (pilot, stationId) =>
  call(pilot, 'POST', '/game/crew/board', { dockedReceipt: dockedReceipt(pilot, { dockedEntityId: stationId }) });
const hire = (pilot, stationId, candidateId) =>
  call(pilot, 'POST', '/game/crew/hire', { candidateId, dockedReceipt: dockedReceipt(pilot, { dockedEntityId: stationId }) });

describe('crew base luck', () => {
  test('pins the scale: 1 to 100, 50 average, a candidate within 8 of it', () => {
    assert.equal(MIN_CREW_LUCK, 1);
    assert.equal(MAX_CREW_LUCK, 100);
    assert.equal(AVERAGE_CREW_LUCK, 50);
    assert.equal(CREW_LUCK_DEVIATION, 8);
  });

  test('a candidate is rolled close to the average, up or down, and the same on every board', () => {
    const rolls = [];
    for (let i = 0; i < 2_000; i++) {
      const seed = candidateSeed(stationAt(i), 11, i % 4);
      const luck = rollLuck(seed);
      assert.ok(Number.isInteger(luck));
      assert.ok(luck >= AVERAGE_CREW_LUCK - CREW_LUCK_DEVIATION && luck <= AVERAGE_CREW_LUCK + CREW_LUCK_DEVIATION, `luck ${luck}`);
      assert.equal(rollLuck(seed), luck);
      assert.equal(generateCandidate(stationAt(i), 11, i % 4).luck, luck);
      rolls.push(luck);
    }
    assert.ok(rolls.some((luck) => luck > AVERAGE_CREW_LUCK), 'some candidates are luckier than average');
    assert.ok(rolls.some((luck) => luck < AVERAGE_CREW_LUCK), 'some are unluckier');
    const mean = rolls.reduce((sum, luck) => sum + luck, 0) / rolls.length;
    assert.ok(Math.abs(mean - AVERAGE_CREW_LUCK) < 1, `mean ${mean}`);
    // The deviation is minimal: more than half of all candidates sit within 3 points of the average.
    const near = rolls.filter((luck) => Math.abs(luck - AVERAGE_CREW_LUCK) <= 3).length;
    assert.ok(near > rolls.length / 2, `${near} of ${rolls.length} within 3`);
  });

  test('a row without luck reads as average', () => {
    assert.equal(baseLuck({}), AVERAGE_CREW_LUCK);
    assert.equal(baseLuck(undefined), AVERAGE_CREW_LUCK);
    assert.equal(baseLuck({ luck: 44 }), 44);
  });
});

describe('quirk luck', () => {
  test('four quirks move luck a little, two up and two down, and say so on the board', () => {
    const moved = Object.fromEntries(QUIRK_IDS.filter((id) => quirkLuck(id) !== 0).map((id) => [QUIRKS[id].key, quirkLuck(id)]));
    assert.deepEqual(moved, { COOL_HEADED: 2, RUSTY: -2, NERVOUS_TELL: -3, CHARMING: 3 });
    for (const id of QUIRK_IDS) {
      assert.ok(Math.abs(quirkLuck(id)) < CREW_LUCK_DEVIATION, id);
      assert.equal(quirkView(id).modifiers.luck, quirkLuck(id));
      assert.equal(/luck on expeditions/.test(QUIRKS[id].summary), quirkLuck(id) !== 0, id);
    }
    assert.equal(quirkLuck('Q99'), 0);
    assert.equal(quirkLuck(undefined), 0);
  });

  test("effective luck is the base moved by the quirk's points, held to the scale", () => {
    assert.equal(effectiveLuck({ luck: 50, quirkId: 'Q01' }), 50);
    assert.equal(effectiveLuck({ luck: 50, quirkId: 'Q13' }), 53);
    assert.equal(effectiveLuck({ luck: 47, quirkId: 'Q08' }), 44);
    assert.equal(effectiveLuck({ quirkId: 'Q04' }), 52);
    assert.equal(effectiveLuck({ luck: 99, quirkId: 'Q13' }), MAX_CREW_LUCK);
    assert.equal(effectiveLuck({ luck: 2, quirkId: 'Q08' }), MIN_CREW_LUCK);
  });
});

describe('luck on the board and the roster', () => {
  test('the board shows a candidate its luck, and a hire keeps it', async () => {
    let found;
    for (let i = 0; i < 20_000 && !found; i++) {
      const { candidates } = generateCrewBoard(stationAt(i), Date.now());
      const candidate = candidates.find((c) => c.rank === 'NOVICE' && c.luck !== AVERAGE_CREW_LUCK && quirkLuck(c.quirkId) !== 0);
      if (candidate) found = { stationId: stationAt(i), candidate };
    }
    assert.ok(found, 'a station offering a Novice with a luck quirk');
    const { stationId, candidate } = found;
    const pilot = await newPilot('Lucky');
    await setCredits(pilot, 5_000);

    const offered = json(await board(pilot, stationId)).candidates.find((c) => c.candidateId === candidate.candidateId);
    assert.equal(offered.luck, candidate.luck);
    assert.equal(offered.effectiveLuck, candidate.luck + quirkLuck(candidate.quirkId));
    assert.equal(offered.quirk.modifiers.luck, quirkLuck(candidate.quirkId));

    const res = await hire(pilot, stationId, candidate.candidateId);
    assert.equal(res.statusCode, 200, res.body);
    const hired = json(res).crew;
    assert.equal(hired.luck, candidate.luck);
    assert.equal(hired.effectiveLuck, offered.effectiveLuck);
    assert.equal((await app.prisma.crewMember.findUnique({ where: { id: hired.id } })).luck, candidate.luck);

    const [listed] = json(await call(pilot, 'GET', '/game/crew')).active;
    assert.equal(listed.luck, candidate.luck);
    assert.equal(listed.effectiveLuck, offered.effectiveLuck);
  });

  test('a member stored without a roll holds the average', async () => {
    const pilot = await newPilot('Plain');
    const member = await addCrew(pilot, { crewClass: 'SCIENCE', quirkId: 'Q13' });
    assert.equal(member.luck, AVERAGE_CREW_LUCK);
    const [listed] = json(await call(pilot, 'GET', '/game/crew')).active;
    assert.equal(listed.luck, AVERAGE_CREW_LUCK);
    assert.equal(listed.effectiveLuck, AVERAGE_CREW_LUCK + 3);
  });
});
