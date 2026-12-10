// One pilot must not be able to hold the whole database pool: its requests in flight are capped before any database
// work, reads take no pilot lock, and nothing reaches for a second connection while a transaction holds one.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { app, call, closeApp, dockedReceipt, json, newPilot } from './helpers.js';
import { pilotRequestLimit } from '../src/lib/pilot-requests.js';
import { lockPilot, reissueToken } from '../src/lib/ship.js';
import env from '../src/config/env.js';

before(async () => { await app.ready(); });
after(closeApp);

const MAX = env.MAX_REQUESTS_IN_FLIGHT_PER_PILOT;

// Runs `run` while a connection of the test's own holds the pilot's lock, as a slow write of that pilot would.
async function whileLocked(pilot, run) {
  const gate = Promise.withResolvers();
  const taken = Promise.withResolvers();
  const holder = app.prisma.$transaction(async (tx) => {
    await lockPilot(tx, pilot.id);
    taken.resolve();
    await gate.promise;
  }, { timeout: 30_000 });
  await Promise.race([taken.promise, holder]);
  try {
    return await run();
  } finally {
    gate.resolve();
    await holder;
  }
}

// `request`, failing the test instead of waiting when it is stuck behind the lock.
async function answered(request) {
  const abort = new AbortController();
  try {
    return await Promise.race([
      request,
      setTimeout(4_000, null, { signal: abort.signal }).then(() => { throw new Error('the request waited for the pilot lock'); })
    ]);
  } finally {
    abort.abort();
  }
}

async function until(condition) {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await setTimeout(10);
  }
  throw new Error('condition never held');
}

// A pilot whose ship and captain exist already.
async function pilotWithShip(prefix) {
  const pilot = await newPilot(prefix);
  const res = await call(pilot, 'GET', '/ship/loadout');
  assert.equal(res.statusCode, 200, res.body);
  return pilot;
}

// app.inject sends nothing until its result is awaited, so `then` starts the request now.
const send = (pilot, method, url, payload) => call(pilot, method, url, payload).then((res) => res);

describe('pilotRequestLimit', () => {
  test('gives out at most `max` slots per pilot and takes each back once', () => {
    const limit = pilotRequestLimit(2);
    const first = limit.acquire('a');
    assert.ok(first);
    assert.ok(limit.acquire('a'));
    assert.equal(limit.acquire('a'), null);
    assert.ok(limit.acquire('b'), 'another pilot has slots of its own');
    first();
    first();
    assert.equal(limit.count('a'), 1);
    assert.ok(limit.acquire('a'));
    assert.equal(limit.acquire('a'), null);
  });
});

describe('requests in flight per pilot', () => {
  test('one past the cap is answered 429 without waiting, and other pilots are served', async () => {
    const pilot = await pilotWithShip('Flood');
    const other = await pilotWithShip('Bystander');
    const queued = await whileLocked(pilot, async () => {
      const writes = Array.from({ length: MAX }, () => send(pilot, 'POST', '/game/cargo/lease'));
      await until(() => app.pilotRequests.count(pilot.id) === MAX);

      for (const [method, url] of [['POST', '/game/cargo/lease'], ['GET', '/ship/loadout']]) {
        const refused = await answered(send(pilot, method, url));
        assert.equal(refused.statusCode, 429, refused.body);
        assert.equal(json(refused).code, 'too_many_requests_in_flight');
        assert.equal(refused.headers['retry-after'], '1');
      }
      assert.equal((await answered(send(other, 'POST', '/game/cargo/lease'))).statusCode, 200);
      return writes;
    });
    for (const res of await Promise.all(queued)) assert.equal(res.statusCode, 200, res.body);
    assert.equal(app.pilotRequests.count(pilot.id), 0);
    assert.equal((await call(pilot, 'GET', '/ship/loadout')).statusCode, 200);
  });

  test('a refused or invalid request gives its slot back', async () => {
    const pilot = await newPilot('Slots');
    for (let i = 0; i <= MAX; i++) {
      assert.equal((await call(pilot, 'POST', '/game/trade/sell', {})).statusCode, 400);
    }
    assert.equal(app.pilotRequests.count(pilot.id), 0);
  });
});

describe('reads while the pilot lock is held', () => {
  test('are answered without waiting for it', async () => {
    const pilot = await pilotWithShip('Reader');
    await whileLocked(pilot, async () => {
      const reads = [
        ['GET', '/ship/loadout'],
        ['GET', '/game/captain'],
        ['GET', '/game/captain/retired'],
        ['GET', '/game/crew'],
        ['POST', '/game/crew/board', { dockedReceipt: dockedReceipt(pilot) }]
      ];
      for (const [method, url, payload] of reads) {
        const res = await answered(send(pilot, method, url, payload));
        assert.equal(res.statusCode, 200, `${url}: ${res.body}`);
      }
    });
  });

  test('a first read still creates one ship and one captain', async () => {
    const pilot = await newPilot('FirstRead');
    await app.prisma.spaceship.deleteMany({ where: { playerId: pilot.id } });
    await app.prisma.captain.deleteMany({ where: { playerId: pilot.id } });
    const results = await Promise.all(['/ship/loadout', '/game/crew', '/game/captain', '/game/captain/retired']
      .map((url) => call(pilot, 'GET', url)));
    for (const res of results) assert.equal(res.statusCode, 200, res.body);
    assert.equal(await app.prisma.spaceship.count({ where: { playerId: pilot.id } }), 1);
    assert.equal(await app.prisma.captain.count({ where: { playerId: pilot.id } }), 1);
  });
});

describe('reissueToken inside a transaction', () => {
  test('reads through that transaction, never the shared client', async () => {
    const pilot = await pilotWithShip('Signer');
    const request = { user: app.jwt.verify(pilot.token) };
    const noSharedClient = {
      signWithExpiry: app.signWithExpiry,
      get prisma() { throw new Error('reissueToken used a second connection'); }
    };
    const token = await app.prisma.$transaction((tx) => reissueToken(noSharedClient, request, {}, {}, {}, tx));
    assert.equal(app.jwt.verify(token).sub, pilot.id);
  });
});
