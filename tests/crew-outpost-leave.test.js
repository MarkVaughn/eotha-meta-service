// Shore leave by the kind of dock the receipt signs (`dockClass`): a station, or a moon or planet outpost.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addCrew, app, call, closeApp, credits, dockedReceipt, json, newPilot, setCredits } from './helpers.js';
import { DockClass, Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import { innStayCredits } from '../src/lib/inn.js';

before(async () => { await app.ready(); });
after(closeApp);

const MIN = 60_000;
const NEUTRAL = 'Q08';
const SPARTAN = 'Q14';
const HOME_BOUND = 'Q17';
const MOON = DockClass.DOCK_CLASS_MOON_OUTPOST;
const PLANET = DockClass.DOCK_CLASS_PLANET_OUTPOST;
const STATION_CLASSES = [DockClass.DOCK_CLASS_ORBITAL_STATION, DockClass.DOCK_CLASS_SOLAR_STATION, DockClass.DOCK_CLASS_UNSPECIFIED, 99];
const row = (id) => app.prisma.crewMember.findUnique({ where: { id } });
const shipOf = (p) => app.prisma.spaceship.findFirst({ where: { playerId: p.id, active: true } });
const chef = (rank, morale = 75) => ({ crewClass: 'CHEF', rank, morale, quirkId: NEUTRAL });

// A pilot with one member at 40 morale (and any `others` aboard), 30 minutes of flight counted and none added by the
// docking or stay that follows.
async function aboard({ others = [], quirkId = NEUTRAL, homeFactionId = 'independent' } = {}) {
  const pilot = await newPilot('Outpost');
  const crew = await addCrew(pilot, { crewClass: 'PILOT', quirkId, homeFactionId, morale: 40 });
  for (const other of others) await addCrew(pilot, other);
  await setCredits(pilot, 1000);
  await app.prisma.spaceship.update({ where: { id: (await shipOf(pilot)).id }, data: { flightMsSinceLeave: 30 * MIN } });
  return { pilot, crew };
}

// The morale the member recovered and the flight minutes still counted after a docking's shore leave.
async function leave(dockClass, { controllingFactionId = '', ...options } = {}) {
  const { pilot, crew } = await aboard(options);
  const receipt = dockedReceipt(pilot, { dockedEntityId: randomUUID(), dockClass, controllingFactionId });
  const res = await call(pilot, 'POST', '/game/crew/shore-leave', { dockedReceipt: receipt });
  assert.equal(res.statusCode, 200, res.body);
  return [(await row(crew.id)).morale - 40, (await shipOf(pilot)).flightMsSinceLeave / MIN];
}

describe('shore leave by dock class', () => {
  test('a station or an unknown class restores 15 and clears the flight; an outpost restores 5 and halves it', async () => {
    for (const dockClass of STATION_CLASSES) {
      assert.deepEqual(await leave(dockClass), [15, 0], `class ${dockClass}`);
    }
    for (const dockClass of [MOON, PLANET]) assert.deepEqual(await leave(dockClass), [5, 15], `class ${dockClass}`);
  });

  test('a working Adept or Master Chef makes an outpost a station; a Novice or low-morale Chef does not', async () => {
    for (const rank of ['ADEPT', 'MASTER']) assert.deepEqual(await leave(PLANET, { others: [chef(rank)] }), [15, 0], rank);
    assert.deepEqual(await leave(PLANET, { others: [chef('NOVICE')] }), [5, 15]);
    assert.deepEqual(await leave(PLANET, { others: [chef('ADEPT', 30)] }), [5, 15]);
  });

  test('a Spartan restores 10 at an outpost and 15 at a station', async () => {
    assert.deepEqual(await leave(MOON, { quirkId: SPARTAN }), [10, 15]);
    assert.deepEqual(await leave(DockClass.DOCK_CLASS_ORBITAL_STATION, { quirkId: SPARTAN }), [15, 0]);
  });

  test('a Home-Bound member restores 12 at a home outpost and 2 at any other', async () => {
    const homeBound = { quirkId: HOME_BOUND, homeFactionId: 'alpha' };
    assert.deepEqual(await leave(PLANET, { ...homeBound, controllingFactionId: 'alpha' }), [12, 15]);
    assert.deepEqual(await leave(PLANET, { ...homeBound, controllingFactionId: 'beta' }), [2, 15]);
  });
});

describe('a paid inn stay by dock class', () => {
  // The price, the member's morale after the docking's leave and after the stay, and the flight minutes still counted.
  async function stay(dockClass, { controllingFactionId = '', wealth = Wealth.WEALTH_COMFORTABLE, pilotQuirkId, ...options } = {}) {
    const { pilot, crew } = await aboard(options);
    if (pilotQuirkId) await app.prisma.captain.update({ where: { playerId: pilot.id }, data: { quirkId: pilotQuirkId } });
    const receipt = dockedReceipt(pilot, { dockedEntityId: randomUUID(), dockClass, controllingFactionId, wealth });
    const res = await call(pilot, 'POST', '/game/captain/rest', { dockedReceipt: receipt });
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.equal(await credits(pilot), 1000 - body.cost_credits);
    const mine = body.crew_morale.find((m) => m.crewId === crew.id);
    return [body.cost_credits, mine.moraleBefore, mine.morale, (await shipOf(pilot)).flightMsSinceLeave / MIN];
  }

  test('an outpost night costs half the station price, rounded up, by the dock\'s wealth', () => {
    const prices = [
      [Wealth.WEALTH_DESTITUTE, 5, 3], [Wealth.WEALTH_STRUGGLING, 8, 4], [Wealth.WEALTH_COMFORTABLE, 12, 6],
      [Wealth.WEALTH_THRIVING, 15, 8], [Wealth.WEALTH_UNSPECIFIED, 15, 8], [99, 15, 8]
    ];
    for (const [wealth, station, outpost] of prices) {
      for (const dockClass of [MOON, PLANET]) assert.equal(innStayCredits({ wealth, dockClass }), outpost, `wealth ${wealth}`);
      for (const dockClass of STATION_CLASSES) assert.equal(innStayCredits({ wealth, dockClass }), station, `wealth ${wealth}`);
    }
  });

  test('a station or an unknown class keeps the station price and rest', async () => {
    for (const dockClass of STATION_CLASSES) {
      assert.deepEqual(await stay(dockClass), [12, 55, 70, 0], `class ${dockClass}`);
    }
  });

  test('an outpost gives outpost rest and halves the flight', async () => {
    // The docking's leave halves the 30 counted minutes to 15, then the stay halves those.
    for (const dockClass of [MOON, PLANET]) assert.deepEqual(await stay(dockClass), [6, 45, 50, 7.5], `class ${dockClass}`);
  });

  test('an Adept Chef makes an outpost night station rest at the outpost price', async () => {
    assert.deepEqual(await stay(PLANET, { others: [chef('ADEPT')] }), [6, 55, 70, 0]);
    assert.deepEqual(await stay(PLANET, { others: [chef('NOVICE')] }), [6, 45, 50, 7.5]);
  });

  test('Spartan and Home-Bound members rest on their outpost terms', async () => {
    assert.deepEqual(await stay(MOON, { quirkId: SPARTAN }), [6, 50, 60, 7.5]);
    const homeBound = { quirkId: HOME_BOUND, homeFactionId: 'alpha' };
    assert.deepEqual(await stay(PLANET, { ...homeBound, controllingFactionId: 'alpha' }), [6, 52, 64, 7.5]);
    assert.deepEqual(await stay(PLANET, { ...homeBound, controllingFactionId: 'beta' }), [6, 42, 44, 7.5]);
  });

  test('a pilot quirk\'s inn discount comes off the outpost price', async () => {
    assert.deepEqual(await stay(MOON, { pilotQuirkId: 'PQ_GOOD_NEIGHBOR' }), [5, 45, 50, 7.5]); // 6 x 0.9 = 5.4
  });
});
