import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { addCrew, app, call, closeApp, dockedReceipt, json, newPilot, pinCrewBoard, setCredits } from './helpers.js';
import {
  CREW_GENDERS, FEMALE_FIRST_NAMES, FIRST_NAMES_BY_GENDER, LAST_NAMES, MALE_FIRST_NAMES, NEUTRAL_FIRST_NAMES
} from '../src/config/crew-names.js';
import { CREW_BOARD_OFFER_COUNT } from '../src/config/crew.js';
import { generateCandidate, generateCrewBoard, placeCrewBoard, stationRoomIds } from '../src/lib/crew-generator.js';
import { retiredCaptainData } from '../src/lib/retirement.js';

const BOARD_NOW = pinCrewBoard();

before(async () => { await app.ready(); });
after(closeApp);

const stationAt = (i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
const board = (pilot, stationId) =>
  call(pilot, 'POST', '/game/crew/board', { dockedReceipt: dockedReceipt(pilot, { dockedEntityId: stationId }) });
const hire = (pilot, stationId, candidateId) =>
  call(pilot, 'POST', '/game/crew/hire', { candidateId, dockedReceipt: dockedReceipt(pilot, { dockedEntityId: stationId }) });
const stored = (id) => app.prisma.crewMember.findUnique({ where: { id } });

// The first Novice on an independent station's board whose name matches `pattern`: any pilot can hire one.
function noviceNamed(pattern) {
  for (let i = 0; i < 20_000; i++) {
    const candidate = generateCrewBoard(stationAt(i), BOARD_NOW).candidates.find((c) => c.rank === 'NOVICE' && pattern.test(c.name));
    if (candidate) return { stationId: stationAt(i), candidate };
  }
  return assert.fail(`no station offers a Novice named like ${pattern}`);
}

describe('the name pool', () => {
  const lists = { FEMALE_FIRST_NAMES, MALE_FIRST_NAMES, NEUTRAL_FIRST_NAMES, LAST_NAMES };

  test('holds the planned numbers of names, each in one list once', () => {
    assert.deepEqual(Object.values(lists).map((list) => list.length), [120, 120, 60, 300]);
    // Case and accents aside, so Bjorn and Björn count as one name.
    const folded = Object.values(lists).flat().map((name) => name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase());
    assert.deepEqual(folded.filter((name, i) => folded.indexOf(name) !== i), []);
  });

  test('has no name with a space, so a full name is one first and one last', () => {
    assert.deepEqual(Object.values(lists).flat().filter((name) => /\s/.test(name)), []);
  });

  test('holds the required names', () => {
    for (const name of ['Björn', 'Pierce', 'Dylan', 'Guillaume', 'Gabriel', 'Miles']) assert.ok(MALE_FIRST_NAMES.includes(name), name);
    for (const name of ['Angelina', 'Ella-Marie', 'Renee', 'Osanna', 'Rosella']) assert.ok(FEMALE_FIRST_NAMES.includes(name), name);
  });
});

describe('a candidate\'s gender', () => {
  const candidates = Array.from({ length: 20_000 }, (_, i) => generateCandidate(stationAt(i), 7, i % CREW_BOARD_OFFER_COUNT));

  test('splits 45 % female, 45 % male and 10 % nonbinary', () => {
    for (const [gender, share] of [['female', 0.45], ['male', 0.45], ['nonbinary', 0.1]]) {
      const got = candidates.filter((c) => c.gender === gender).length / candidates.length;
      assert.ok(Math.abs(got - share) < 0.015, `${gender} ${got}`);
    }
  });

  test('is always fitted by the first name, which may be any the gender allows', () => {
    const used = Object.fromEntries(CREW_GENDERS.map((gender) => [gender, new Set()]));
    for (const { name, gender } of candidates) {
      const [first, last] = name.split(' ');
      assert.ok(FIRST_NAMES_BY_GENDER[gender].includes(first), `${first} for ${gender}`);
      assert.ok(LAST_NAMES.includes(last), last);
      used[gender].add(first);
    }
    assert.ok(used.female.has('Ella-Marie') && used.male.has('Björn'));
    for (const gender of CREW_GENDERS) {
      assert.ok(NEUTRAL_FIRST_NAMES.some((name) => used[gender].has(name)), `a neutral name for ${gender}`);
    }
  });
});

// Taken from the generator as it was before names had genders: drawing the gender moves no other roll.
const PINNED = [
  [[stationAt(1), 7, 0, '', 'STANDARD'],
    { slotIndex: 0, candidateId: 'cand-0-d81d7622', crewClass: 'DOCTOR', rank: 'NOVICE', homeFactionId: 'independent', quirkId: 'Q14', loyalty: { alpha: 49, beta: 25, gamma: 46 }, luck: 56 }],
  [[stationAt(2), 11, 1, 'alpha', 'STANDARD'],
    { slotIndex: 1, candidateId: 'cand-1-8440ab11', crewClass: 'DOCTOR', rank: 'NOVICE', homeFactionId: 'gamma', quirkId: 'Q13', loyalty: { alpha: 72, beta: 21, gamma: 46 }, luck: 50 }],
  [[stationAt(3), 1000, 3, 'gamma', 'STANDARD'],
    { slotIndex: 3, candidateId: 'cand-3-4456e547', crewClass: 'COMMS_OFFICER', rank: 'MASTER', homeFactionId: 'alpha', quirkId: 'Q11', loyalty: { alpha: 52, beta: 40, gamma: 80 }, luck: 43 }],
  [[stationAt(4), 9, 2, 'beta', 'GUILD_YARD'],
    { slotIndex: 2, candidateId: 'cand-2-1ac2defb', crewClass: 'ENGINEER', rank: 'MASTER', homeFactionId: 'beta', quirkId: 'Q10', loyalty: { alpha: 35, beta: 64, gamma: 57 }, luck: 52 }],
  [[stationAt(5), 9, 3, '', 'GUILD_YARD'],
    { slotIndex: 3, candidateId: 'cand-3-10e4b765', crewClass: 'ENGINEER', rank: 'MASTER', homeFactionId: 'alpha', quirkId: 'Q16', loyalty: { alpha: 62, beta: 39, gamma: 42 }, luck: 54 }]
];
const PINNED_PLACEMENTS = [
  { locationId: 'WORKSHOP_SHIPYARD', placementContext: 'haggling_parts', joinReasonSeed: '6a92ff0f1c1b5e5be7217e764dfd71a4cf9e149107047d6926fba3ccca107ee2' },
  { locationId: 'ACADEMY_LAB', placementContext: 'researching', joinReasonSeed: '89b13cd6791d90ebcc57f1d419b13616ec6a046668643ed822aaebe9ac8d177c' },
  { locationId: 'MARKETPLACE', placementContext: 'shopping', joinReasonSeed: 'e99d9edc0170d2b7a36655262124cf90319f26b5c8cce0f7b6c7dd31c8202727' },
  { locationId: 'MESS_BAR', placementContext: 'corner_booth', joinReasonSeed: 'd825a9728049d6ff7750f8932afc747e77ce5982c8255a6c71d6eebc5d476938' }
];

describe('the rest of a candidate', () => {
  test('is as it was for the same seed', () => {
    for (const [args, expected] of PINNED) {
      const { name, gender, ...rest } = generateCandidate(...args);
      assert.deepEqual(rest, expected, `${name} (${gender})`);
    }
  });

  test('stands where it did', () => {
    const { window, candidates } = generateCrewBoard(stationAt(6), 1_700_000_000_000);
    const rooms = stationRoomIds([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(placeCrewBoard(stationAt(6), window.index, candidates, rooms), PINNED_PLACEMENTS);
  });
});

describe('gender on the board and the roster', () => {
  // An accented first or last name, and a hyphenated one: nothing on the way may alter either.
  for (const [kind, pattern] of [['an accented', /[^\x00-\x7f]/], ['a hyphenated', /-/]]) {
    test(`a candidate with ${kind} name is hired with that name and gender`, async () => {
      const { stationId, candidate } = noviceNamed(pattern);
      const pilot = await newPilot('Named');
      await setCredits(pilot, 5_000);

      const offered = json(await board(pilot, stationId)).candidates.find((c) => c.candidateId === candidate.candidateId);
      assert.deepEqual([offered.name, offered.gender], [candidate.name, candidate.gender]);

      const res = await hire(pilot, stationId, candidate.candidateId);
      assert.equal(res.statusCode, 200, res.body);
      const hired = json(res).crew;
      assert.deepEqual([hired.name, hired.gender], [candidate.name, candidate.gender]);
      const row = await stored(hired.id);
      assert.deepEqual([row.name, row.gender], [candidate.name, candidate.gender]);

      const [listed] = json(await call(pilot, 'GET', '/game/crew')).active;
      assert.deepEqual([listed.name, listed.gender], [candidate.name, candidate.gender]);
    });
  }

  test('the onboarding navigator is stored with its gender', async () => {
    const pilot = await newPilot('Navigated');
    const portrait = {
      gender: 'female', bodyType: 'average', age: 'adult', skin: 'olive', eyes: 'hazel',
      hair: { style: 'bob', color: 'chestnut', facial: 'none' }, accessories: ['scar'], clothes: { style: 'jumpsuit', color: 'teal' }
    };
    const named = await call(pilot, 'POST', '/game/onboarding/pilot', { pilotName: 'Mae Orlov', gender: 'female', portrait });
    assert.equal(named.statusCode, 200, named.body);
    await app.prisma.playerOnboarding.update({ where: { playerId: pilot.id }, data: { status: 'M6_ACTIVE', chartingCompletedAt: new Date() } });

    const res = await call(pilot, 'POST', '/game/onboarding/advance', { step: 'M6' });
    assert.equal(res.statusCode, 200, res.body);
    const candidate = generateCandidate(`onboarding:${pilot.id}`, 0, 0);
    const row = await stored(json(res).granted.crewId);
    assert.deepEqual([row.name, row.gender], [candidate.name, candidate.gender]);
  });

  test('a member hired before genders were stored is answered without the field', async () => {
    const pilot = await newPilot('Veteran');
    await setCredits(pilot, 100);
    const member = await addCrew(pilot, { name: 'Kaelen Vance' });
    assert.equal(member.gender, null);

    const [listed] = json(await call(pilot, 'GET', '/game/crew')).active;
    assert.equal(listed.name, 'Kaelen Vance');
    assert.ok(!('gender' in listed));

    const rested = await call(pilot, 'POST', '/game/captain/rest', { dockedReceipt: dockedReceipt(pilot) });
    assert.equal(rested.statusCode, 200, rested.body);
    assert.ok(!('gender' in json(rested).crew[0]));
  });

  test('the captain rest answer sends a stored gender', async () => {
    const pilot = await newPilot('Rested');
    await setCredits(pilot, 100);
    await addCrew(pilot, { gender: 'nonbinary' });

    const res = await call(pilot, 'POST', '/game/captain/rest', { dockedReceipt: dockedReceipt(pilot) });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).crew[0].gender, 'nonbinary');
  });

  test('a retired captain keeps the gender of the captain', () => {
    const data = retiredCaptainData({ name: 'Björn Vance', gender: 'male', unlockedTraits: [] }, {
      tier: 'EARLY_DISCHARGE', level: 1, factions: {}, dock: {}
    });
    assert.equal(data.gender, 'male');
  });
});
