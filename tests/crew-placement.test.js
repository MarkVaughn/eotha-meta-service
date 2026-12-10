import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { app, call, closeApp, dockedReceipt, json, newPilot, pinCrewBoard } from './helpers.js';
import { CREW_BOARD_OFFER_COUNT } from '../src/config/crew.js';
import { CREW_ROOM_SOFT_CAP, CREW_ROOM_WEIGHTS, STATION_ROOM_IDS, placementContext } from '../src/config/crew-placement.js';
import { generateCrewBoard, placeCrewBoard, stationRoomIds } from '../src/lib/crew-generator.js';
import { LocationType } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';

const BOARD_NOW = pinCrewBoard();

// Where each hiring-board candidate stands on a docked station (design docked-stations §7.1): drawn by class over the
// rooms the verified DockedReceipt V5 signs, at most two to a room while another has space.

after(closeApp);

const stationAt = (i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
const ALL_ROOMS = STATION_ROOM_IDS.map((_, i) => i + 1);
const NOW = 1_800_000_000_000;

// The board of `stationAt(i)` at NOW placed over `rooms` (LocationType numbers).
function placedBoard(i, rooms) {
  const { window, candidates } = generateCrewBoard(stationAt(i), NOW);
  return { candidates, placements: placeCrewBoard(stationAt(i), window.index, candidates, stationRoomIds(rooms)) };
}

const countBy = (values) => values.reduce((m, v) => m.set(v, (m.get(v) ?? 0) + 1), new Map());

describe('the room table', () => {
  test('room ids are the LocationType names without the prefix, in number order', () => {
    STATION_ROOM_IDS.forEach((id, i) => assert.equal(LocationType[`LOCATION_TYPE_${id}`], i + 1, id));
  });

  test('every class has weights summing to 100, and only over known rooms', () => {
    for (const [crewClass, weights] of Object.entries(CREW_ROOM_WEIGHTS)) {
      assert.equal(Object.values(weights).reduce((a, b) => a + b, 0), 100, crewClass);
      for (const room of Object.keys(weights)) assert.ok(STATION_ROOM_IDS.includes(room), `${crewClass} ${room}`);
      assert.ok(weights.DOCKING_CONCOURSE > 0, `${crewClass} can always stand in the concourse`);
    }
  });

  test('placement contexts follow the class, then the rank, then the room', () => {
    assert.equal(placementContext('INFIRMARY', 'DOCTOR', 'NOVICE'), 'practitioner');
    assert.equal(placementContext('INFIRMARY', 'GUNNER', 'ADEPT'), 'patient');
    assert.equal(placementContext('WORKSHOP_SHIPYARD', 'ENGINEER', 'NOVICE'), 'tinkering');
    assert.equal(placementContext('WORKSHOP_SHIPYARD', 'PILOT', 'NOVICE'), 'haggling_parts');
    assert.equal(placementContext('MESS_BAR', 'SMUGGLER', 'NOVICE'), 'corner_booth');
    assert.equal(placementContext('MESS_BAR', 'CHEF', 'NOVICE'), 'cooking');
    assert.equal(placementContext('MESS_BAR', 'PILOT', 'MASTER'), 'drinking');
    assert.equal(placementContext('ACADEMY_LAB', 'SCIENCE', 'MASTER'), 'instructor');
    assert.equal(placementContext('ACADEMY_LAB', 'SCIENCE', 'ADEPT'), 'researching');
    assert.equal(placementContext('ACADEMY_LAB', 'GUNNER', 'MASTER'), 'drilling');
    assert.equal(placementContext('OFFICIAL_BUILDING', 'DIPLOMAT', 'NOVICE'), 'attache');
    assert.equal(placementContext('DOCKING_CONCOURSE', 'DIPLOMAT', 'NOVICE'), 'waiting_berth');
  });
});

describe('stationRoomIds', () => {
  test('maps the signed numbers to room ids in number order', () => {
    assert.deepEqual(stationRoomIds([1, 2, 4]), ['DOCKING_CONCOURSE', 'WORKSHOP_SHIPYARD', 'MESS_BAR']);
    assert.deepEqual(stationRoomIds(ALL_ROOMS), STATION_ROOM_IDS);
  });

  test('ignores a number it does not know and always has the concourse', () => {
    assert.deepEqual(stationRoomIds([3, 42, 4096]), ['DOCKING_CONCOURSE', 'MARKETPLACE']);
    assert.deepEqual(stationRoomIds([]), ['DOCKING_CONCOURSE']);
    assert.deepEqual(stationRoomIds(), ['DOCKING_CONCOURSE']);
  });
});

describe('placeCrewBoard', () => {
  test('leaves the candidates exactly as the board generates them', () => {
    const generated = generateCrewBoard(stationAt(1), NOW).candidates;
    const { candidates } = placedBoard(1, ALL_ROOMS);
    assert.deepEqual(candidates, generated);
  });

  test('is the same on every call, and moves with the station and the window', () => {
    const { placements } = placedBoard(2, ALL_ROOMS);
    assert.deepEqual(placedBoard(2, ALL_ROOMS).placements, placements);
    const seeds = new Set(placements.map((p) => p.joinReasonSeed));
    assert.equal(seeds.size, CREW_BOARD_OFFER_COUNT);
    for (const p of placements) assert.match(p.joinReasonSeed, /^[0-9a-f]{64}$/);
    assert.notDeepEqual(placedBoard(3, ALL_ROOMS).placements.map((p) => p.joinReasonSeed), placements.map((p) => p.joinReasonSeed));
  });

  test('puts every candidate in a room the dock has, with weight for its class, at most two to a room', () => {
    const docks = [ALL_ROOMS, [1, 2, 4], [1, 2, 3, 4, 7, 9], [1, 2, 3, 4, 5, 6]];
    for (let i = 0; i < 400; i++) {
      for (const rooms of docks) {
        const present = stationRoomIds(rooms);
        const { candidates, placements } = placedBoard(i, rooms);
        assert.equal(placements.length, candidates.length);
        placements.forEach((p, slot) => {
          const { crewClass, rank } = candidates[slot];
          assert.ok(present.includes(p.locationId), `${p.locationId} at a dock with ${present}`);
          assert.ok(CREW_ROOM_WEIGHTS[crewClass][p.locationId] > 0, `${crewClass} in ${p.locationId}`);
          assert.equal(p.placementContext, placementContext(p.locationId, crewClass, rank));
        });
        for (const [room, n] of countBy(placements.map((p) => p.locationId))) {
          assert.ok(n <= CREW_ROOM_SOFT_CAP, `${n} candidates in ${room} at station ${i}`);
        }
      }
    }
  });

  test('never places anyone in a room the dock lacks, such as an infirmary at a mining dock', () => {
    const miningDock = [1, 2, 3, 4, 7, 9];
    for (let i = 0; i < 400; i++) {
      for (const p of placedBoard(i, miningDock).placements) assert.notEqual(p.locationId, 'INFIRMARY');
    }
  });

  test('overflows to the least-crowded room once every room with weight is full', () => {
    // Only the concourse: everyone stands there, past the soft cap.
    for (const rooms of [[], [1], [42]]) {
      const { placements } = placedBoard(5, rooms);
      assert.deepEqual(placements.map((p) => p.locationId), Array(CREW_BOARD_OFFER_COUNT).fill('DOCKING_CONCOURSE'));
      for (const p of placements) assert.equal(p.placementContext, 'waiting_berth');
    }
  });

  test('follows the class weights: a doctor at a full station stands in the infirmary most often', () => {
    const rooms = [];
    for (let i = 0; rooms.length < 300 && i < 20_000; i++) {
      const { candidates, placements } = placedBoard(i, ALL_ROOMS);
      // The first candidate of the board has every room open, so its room is drawn by its weights alone.
      if (candidates[0].crewClass === 'DOCTOR') rooms.push(placements[0].locationId);
    }
    const counts = countBy(rooms);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    assert.equal(top, 'INFIRMARY');
    assert.ok(!counts.has('WORKSHOP_SHIPYARD') && !counts.has('EXPLORERS_GUILD') && !counts.has('OFFICIAL_BUILDING'));
  });
});

describe('POST /game/crew/board places candidates in the signed rooms', () => {
  const board = (pilot, stationId, stationRooms) =>
    call(pilot, 'POST', '/game/crew/board', { dockedReceipt: dockedReceipt(pilot, { dockedEntityId: stationId, stationRooms }) });

  before(async () => { await app.ready(); });

  test('the same four candidates as before, each in a room of the dock', async () => {
    const pilot = await newPilot('Placement');
    const stationId = stationAt(7);
    const stationRooms = [1, 2, 4, 6];
    const res = await board(pilot, stationId, stationRooms);
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    const { window, candidates } = generateCrewBoard(stationId, BOARD_NOW);
    const placements = placeCrewBoard(stationId, window.index, candidates, stationRoomIds(stationRooms));
    assert.deepEqual(body.candidates.map((c) => c.candidateId), candidates.map((c) => c.candidateId));
    body.candidates.forEach((view, i) => {
      assert.ok(['DOCKING_CONCOURSE', 'WORKSHOP_SHIPYARD', 'MESS_BAR', 'INFIRMARY'].includes(view.locationId), view.locationId);
      assert.equal(view.locationId, placements[i].locationId);
      assert.equal(view.placementContext, placements[i].placementContext);
      assert.equal(view.joinReasonSeed, placements[i].joinReasonSeed);
    });
  });

  test('a receipt that names no rooms puts everyone in the concourse', async () => {
    const pilot = await newPilot('NoRooms');
    const res = await board(pilot, stationAt(8), []);
    assert.equal(res.statusCode, 200, res.body);
    for (const view of json(res).candidates) assert.equal(view.locationId, 'DOCKING_CONCOURSE');
  });

  test('a room list altered after signing is refused, not placed from', async () => {
    const pilot = await newPilot('ForgedRooms');
    const honest = dockedReceipt(pilot, { dockedEntityId: stationAt(9), stationRooms: [1, 2] });
    const res = await call(pilot, 'POST', '/game/crew/board', { dockedReceipt: { ...honest, stationRooms: [1, 2, 4] } });
    assert.equal(res.statusCode, 403, res.body);
  });

  test('a receipt without a room list is refused by the schema', async () => {
    const pilot = await newPilot('V4Shaped');
    const { stationRooms, ...v4Shaped } = dockedReceipt(pilot);
    assert.ok(Array.isArray(stationRooms));
    assert.equal((await call(pilot, 'POST', '/game/crew/board', { dockedReceipt: v4Shaped })).statusCode, 400);
  });
});
