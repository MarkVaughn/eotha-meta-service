import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { app, call, closeApp, json, newPilot } from './helpers.js';
import { normalizePilotName, pilotNameRefusal } from '../src/lib/pilot-identity.js';

after(closeApp);

const portrait = (overrides = {}) => ({
  gender: 'female', bodyType: 'average', age: 'elder', skin: 'olive', eyes: 'hazel',
  hair: { style: 'bob', color: 'chestnut', facial: 'none' },
  accessories: ['scar'], clothes: { style: 'jumpsuit', color: 'teal' }, expression: 'neutral',
  ...overrides
});
const body = (overrides = {}) => ({ pilotName: 'Kaelen Vance', gender: 'female', portrait: portrait(), ...overrides });
const read = (pilot) => call(pilot, 'GET', '/game/onboarding/pilot');
const save = (pilot, payload) => call(pilot, 'POST', '/game/onboarding/pilot', payload);

describe('pilot name rules', () => {
  test('normalizes surrounding and repeated whitespace', () => {
    assert.equal(normalizePilotName('  Kaelen \t  Vance '), 'Kaelen Vance');
  });

  test('accepts ordinary names, including ones that spell a blocked word inside them', () => {
    for (const name of ['Bob', 'Kaelen Vance', "Mae O'Brien", 'Jean-Luc', 'Rook 77', 'Rook 455', 'Unit 7175', 'Cassius', 'Hancock', 'Aspen Isaacs', 'Andrew Horne', 'Ash Ito', 'Josh Ito', 'Dick Grayson', 'Yoshitaka', 'Yoshitomo']) {
      assert.equal(pilotNameRefusal(name), null, name);
    }
  });

  test('refuses a bad name with its code', () => {
    const cases = {
      pilot_name_length: ['Al', '', 'A'.repeat(21)],
      pilot_name_chars: ['-Bob', 'Bob-', 'Jo--Ann', "Jo''Ann", "Jo -'- Ann", 'A - - B', 'Bob_1', '<b>Bob</b>', 'Bob \u{1F680}', 'Zo\u00eb'],
      pilot_name_reserved: ['Admin', 'sys-tem', '4dmin', 'Pilot-0123456789ab', 'Syndicate'],
      pilot_name_profane: ['Fuck', 'xXfuckXx', 'sh1t head', 'a55', 'Big Ass', 'Ass99', 'Xx-n1gger-xX']
    };
    for (const [code, names] of Object.entries(cases)) {
      for (const name of names) assert.equal(pilotNameRefusal(name), code, name);
    }
  });
});

describe('POST /game/onboarding/pilot', () => {
  test('saves the name, gender and portrait once, and names the starter captain but not the ship', async () => {
    const pilot = await newPilot('Onboard');
    assert.deepEqual(json(await read(pilot)), { needsPilotSetup: true, pilotName: null, gender: null, portrait: null });

    const res = await save(pilot, body({ pilotName: '  Kaelen   Vance ' }));
    assert.equal(res.statusCode, 200, res.body);
    const { expression, ...saved } = portrait();
    const expected = { needsPilotSetup: false, pilotName: 'Kaelen Vance', gender: 'female', portrait: saved };
    const { onboarding, token, ...view } = json(res);
    assert.deepEqual(view, expected);
    assert.equal(onboarding.status, 'STORY_STANCE');
    assert.equal(app.jwt.verify(token).pilot_name, 'Kaelen Vance');
    assert.deepEqual(json(await read(pilot)), expected);

    const captain = await app.prisma.captain.findUnique({ where: { playerId: pilot.id } });
    const ship = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
    const player = await app.prisma.player.findUnique({ where: { id: pilot.id } });
    assert.equal(captain.name, 'Kaelen Vance');
    assert.equal(ship.callsign, pilot.callsign);
    assert.equal(player.callsign, pilot.callsign, 'the account handle is unchanged');

    const again = await save(pilot, body({ pilotName: 'Someone Else' }));
    assert.equal(again.statusCode, 409);
    assert.equal(json(again).error, 'pilot_already_named');
    assert.equal(json(await read(pilot)).pilotName, 'Kaelen Vance');
  });

  test('lets two pilots share a name', async () => {
    for (const pilot of [await newPilot('Twin'), await newPilot('Twin')]) {
      assert.equal((await save(pilot, body({ pilotName: 'Bob' }))).statusCode, 200);
    }
  });

  test('names a captain created after the pilot was named, and leaves the new ship on the account handle', async () => {
    const pilot = await newPilot('Later');
    await app.prisma.player.update({ where: { id: pilot.id }, data: { pilotName: 'Bob', pilotNamedAt: new Date() } });
    await app.prisma.captain.delete({ where: { playerId: pilot.id } });

    const res = await call(pilot, 'GET', '/game/captain');
    assert.equal(res.statusCode, 200, res.body);

    const captain = await app.prisma.captain.findUnique({ where: { playerId: pilot.id } });
    const ship = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
    assert.equal(captain.name, 'Bob');
    assert.equal(ship.callsign, pilot.callsign);
  });

  test('refuses a bad name or portrait and saves nothing', async () => {
    const pilot = await newPilot('Refused');
    const profane = await save(pilot, body({ pilotName: 'Fuck' }));
    assert.equal(profane.statusCode, 400);
    assert.equal(json(profane).error, 'pilot_name_profane');
    for (const payload of [
      body({ gender: 'other' }),
      body({ gender: 'male' }),
      body({ portrait: portrait({ skin: 'green' }) }),
      body({ portrait: portrait({ hair: { style: 'bob', color: 'chestnut' } }) }),
      body({ portrait: portrait({ accessories: ['crown'] }) }),
      body({ portrait: portrait({ clothes: undefined }) }),
      body({ portrait: portrait({ clothes: { style: 'jumpsuit' } }) })
    ]) {
      const res = await save(pilot, payload);
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
    }
    assert.equal(json(await read(pilot)).needsPilotSetup, true);
  });

  test('needs a session', async () => {
    const res = await app.inject({ method: 'GET', url: '/game/onboarding/pilot' });
    assert.equal(res.statusCode, 401);
  });
});
