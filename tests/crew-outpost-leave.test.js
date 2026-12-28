// Shore leave by the kind of dock the receipt signs (`dockClass`): a station, or a moon or planet outpost.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addCrew, app, call, closeApp, dockedReceipt, json, newPilot, setCredits } from './helpers.js';
import { DockClass } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';

before(async () => { await app.ready(); });
after(closeApp);

const MIN = 60_000;
const NEUTRAL = 'Q08';
const SPARTAN = 'Q14';
const HOME_BOUND = 'Q17';
const MOON = DockClass.DOCK_CLASS_MOON_OUTPOST;
const PLANET = DockClass.DOCK_CLASS_PLANET_OUTPOST;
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
    for (const dockClass of [DockClass.DOCK_CLASS_ORBITAL_STATION, DockClass.DOCK_CLASS_SOLAR_STATION, DockClass.DOCK_CLASS_UNSPECIFIED, 99]) {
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
  test('restores full station terms at an outpost too, on top of the docking\'s outpost leave', async () => {
    // [quirk options, morale after the docking's leave and after the stay]
    for (const [options, gains] of [
      [{}, [45, 60]],
      [{ quirkId: SPARTAN }, [50, 65]],
      [{ quirkId: HOME_BOUND, homeFactionId: 'alpha' }, [42, 50]]
    ]) {
      const { pilot, crew } = await aboard(options);
      const receipt = dockedReceipt(pilot, { dockedEntityId: randomUUID(), dockClass: PLANET });
      const res = await call(pilot, 'POST', '/game/captain/rest', { dockedReceipt: receipt });
      assert.equal(res.statusCode, 200, res.body);
      const mine = json(res).crew_morale.find((m) => m.crewId === crew.id);
      assert.deepEqual([mine.moraleBefore, mine.morale], gains, options.quirkId);
      assert.equal((await shipOf(pilot)).flightMsSinceLeave, 0);
    }
  });
});
