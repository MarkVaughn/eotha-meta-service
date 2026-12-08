import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addCrew, app, call, closeApp, credits, dockedReceipt, json, newPilot, setCredits } from './helpers.js';
import { Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import { INN_STAY_COOLDOWN_MS, INN_STAY_CREDITS, innStayCredits } from '../src/lib/inn.js';
import { SHORE_LEAVE_COOLDOWN_MS } from '../src/config/crew.js';

before(async () => { await app.ready(); });
after(closeApp);

const MIN = 60_000;
const NEUTRAL = 'Q08';
const rest = (pilot, receipt, extra = {}) => call(pilot, 'POST', '/game/captain/rest', { dockedReceipt: receipt, ...extra });
const row = (id) => app.prisma.crewMember.findUnique({ where: { id } });
const shipOf = (pilot) => app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
const leaveRow = async (pilot, stationId) => {
  const ship = await shipOf(pilot);
  return app.prisma.crewShoreLeave.findUnique({ where: { spaceshipId_stationId: { spaceshipId: ship.id, stationId } } });
};
// When the crew last took leave at `stationId` (a docking's or a stay's), and when the captain last paid for a stay there.
const leaveAt = async (pilot, stationId) => { const leave = await leaveRow(pilot, stationId); return leave && Number(leave.lastLeaveAtMs); };
const stayAt = async (pilot, stationId) => {
  const leave = await leaveRow(pilot, stationId);
  return leave && leave.lastInnStayAtMs != null ? Number(leave.lastInnStayAtMs) : null;
};
// A receipt for a docking `minutes` ago at a new dock, issued now: its own leave was taken then.
const dockedFor = (pilot, minutes, overrides = {}) =>
  dockedReceipt(pilot, { dockedEntityId: randomUUID(), dockedAtMs: Date.now() - minutes * MIN, ...overrides });

describe('inn stay prices', () => {
  test('a night costs 5 to 15 cr by the dock\'s wealth, and the top price where the wealth is unknown', () => {
    assert.deepEqual(INN_STAY_CREDITS, {
      [Wealth.WEALTH_DESTITUTE]: 5, [Wealth.WEALTH_STRUGGLING]: 8, [Wealth.WEALTH_COMFORTABLE]: 12, [Wealth.WEALTH_THRIVING]: 15
    });
    assert.equal(innStayCredits({ wealth: Wealth.WEALTH_DESTITUTE }), 5);
    assert.equal(innStayCredits({ wealth: Wealth.WEALTH_STRUGGLING }), 8);
    assert.equal(innStayCredits({ wealth: Wealth.WEALTH_COMFORTABLE }), 12);
    assert.equal(innStayCredits({ wealth: Wealth.WEALTH_THRIVING }), 15);
    assert.equal(innStayCredits({ wealth: Wealth.WEALTH_UNSPECIFIED }), 15);
    assert.equal(innStayCredits({ wealth: 99 }), 15);
  });
});

describe('POST /game/captain/rest', () => {
  test('charges the stay, records the dock first, and gives the crew aboard another shore leave', async () => {
    const pilot = await newPilot('Rest');
    const crew = await addCrew(pilot, { crewClass: 'PILOT', quirkId: NEUTRAL, morale: 40 });
    await setCredits(pilot, 100);
    const receipt = dockedFor(pilot, 20);
    const before = Date.now();
    const res = await rest(pilot, receipt);
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.deepEqual([body.cost_credits, body.credits], [12, 88]);
    assert.equal(await credits(pilot), 88);
    // The docking 20 minutes ago gave its own leave (+15); the stay gives the next one.
    assert.equal(body.docking.recovery, true);
    assert.deepEqual(body.crew_morale, [{ crewId: crew.id, crewClass: 'PILOT', moraleBefore: 55, morale: 70, moraleBand: 'NOMINAL', moraleGain: 15 }]);
    assert.equal((await row(crew.id)).morale, 70);
    assert.equal(body.crew[0].morale, 70);
    assert.ok(body.rested_at_ms >= before && body.rested_at_ms <= Date.now());
    assert.equal(body.next_rest_at_ms, body.rested_at_ms + INN_STAY_COOLDOWN_MS);
    assert.equal(INN_STAY_COOLDOWN_MS, SHORE_LEAVE_COOLDOWN_MS);
    assert.equal(await leaveAt(pilot, receipt.dockedEntityId), body.rested_at_ms);
    assert.equal(await stayAt(pilot, receipt.dockedEntityId), body.rested_at_ms);
    const ship = await shipOf(pilot);
    assert.deepEqual([ship.flightMsSinceLeave, ship.lastLeaveStationId], [0, receipt.dockedEntityId]);
    assert.deepEqual(app.jwt.verify(body.token).ship_attributes, body.ship_attributes);
  });

  test('a stay can be bought right after docking, on top of the docking\'s leave, then waits out the inn\'s cooldown', async () => {
    const pilot = await newPilot('RestDocked');
    const crew = await addCrew(pilot, { crewClass: 'PILOT', quirkId: NEUTRAL, morale: 20 });
    await setCredits(pilot, 100);
    // A docking just now gives its own free leave (+15), which does not start the inn's timer: the night is sold and
    // the stay gives the next +15.
    const receipt = dockedReceipt(pilot, { dockedEntityId: randomUUID() });
    const first = await rest(pilot, receipt);
    assert.equal(first.statusCode, 200, first.body);
    const body = json(first);
    assert.equal(body.docking.recovery, true);
    assert.deepEqual(body.crew_morale.map((m) => [m.crewId, m.moraleBefore, m.morale, m.moraleGain]), [[crew.id, 35, 50, 15]]);
    assert.equal((await row(crew.id)).morale, 50);
    assert.equal(await credits(pilot), 88);
    assert.equal(body.next_rest_at_ms, body.rested_at_ms + INN_STAY_COOLDOWN_MS);
    assert.equal(await stayAt(pilot, receipt.dockedEntityId), body.rested_at_ms);

    // The next paid night at this dock waits the cooldown out; the refusal is uncharged and changes nothing.
    const shipBefore = await shipOf(pilot);
    const again = await rest(pilot, receipt);
    assert.equal(again.statusCode, 409, again.body);
    assert.equal(json(again).error, 'rest_cooldown');
    assert.equal(json(again).next_rest_at_ms, body.next_rest_at_ms);
    assert.ok(json(again).retry_after_ms > 0 && json(again).retry_after_ms <= INN_STAY_COOLDOWN_MS);
    assert.equal(await credits(pilot), 88);
    assert.equal((await row(crew.id)).morale, 50);
    assert.deepEqual(await shipOf(pilot), shipBefore);

    // Another dock keeps its own timer: right after docking there, a night is sold again, up to the rested cap.
    const elsewhere = dockedReceipt(pilot, { dockedEntityId: randomUUID(), dockedAtMs: receipt.dockedAtMs + 1_000 });
    const there = await rest(pilot, elsewhere);
    assert.equal(there.statusCode, 200, there.body);
    assert.equal(json(there).docking.recovery, true);
    assert.deepEqual(json(there).crew_morale.map((m) => [m.moraleBefore, m.morale, m.moraleGain]), [[65, 80, 15]]);
    assert.equal(await credits(pilot), 76);
  });

  test('only paid stays start the inn\'s timer, and a docking\'s own leave keeps its cooldown', async () => {
    const pilot = await newPilot('RestLater');
    const crew = await addCrew(pilot, { crewClass: 'PILOT', quirkId: NEUTRAL, morale: 20 });
    await setCredits(pilot, 100);
    const receipt = dockedFor(pilot, 20);
    const first = await rest(pilot, receipt);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal((await row(crew.id)).morale, 50);
    // The paid stay's timer has run out, but the stay is still this dock's last leave.
    const ship = await shipOf(pilot);
    await app.prisma.crewShoreLeave.update({
      where: { spaceshipId_stationId: { spaceshipId: ship.id, stationId: receipt.dockedEntityId } },
      data: { lastInnStayAtMs: BigInt(Date.now() - INN_STAY_COOLDOWN_MS) }
    });
    // Docking here again within the shore-leave cooldown gives no free leave; the stay is sold and gives its own.
    const later = await rest(pilot, dockedReceipt(pilot, { dockedEntityId: receipt.dockedEntityId }));
    assert.equal(later.statusCode, 200, later.body);
    assert.deepEqual([json(later).docking.applied, json(later).docking.recovery], [true, false]);
    assert.deepEqual(json(later).crew_morale.map((m) => [m.moraleBefore, m.morale, m.moraleGain]), [[50, 65, 15]]);
    assert.equal(await credits(pilot), 76);
    assert.equal(await stayAt(pilot, receipt.dockedEntityId), json(later).rested_at_ms);
    assert.equal(await leaveAt(pilot, receipt.dockedEntityId), json(later).rested_at_ms);
  });

  test('the price follows the dock\'s signed wealth', async () => {
    for (const [wealth, cost] of [[Wealth.WEALTH_DESTITUTE, 5], [Wealth.WEALTH_STRUGGLING, 8], [Wealth.WEALTH_THRIVING, 15], [Wealth.WEALTH_UNSPECIFIED, 15]]) {
      const pilot = await newPilot('RestPrice');
      await setCredits(pilot, 100);
      const res = await rest(pilot, dockedFor(pilot, 20, { wealth }));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).cost_credits, cost, String(wealth));
      assert.equal(await credits(pilot), 100 - cost);
    }
  });

  test('a stay the pilot cannot afford is refused 402 and changes nothing', async () => {
    const pilot = await newPilot('RestBroke');
    const crew = await addCrew(pilot, { crewClass: 'PILOT', quirkId: NEUTRAL, morale: 40 });
    await setCredits(pilot, 11);
    const receipt = dockedFor(pilot, 20);
    // A long leg ends at this dock, so recording it would charge a flight stipend.
    await app.prisma.spaceship.update({ where: { id: (await shipOf(pilot)).id }, data: { lastCrewDockedAtMs: BigInt(receipt.dockedAtMs - 180 * MIN) } });
    const shipBefore = await shipOf(pilot);
    const crewBefore = await row(crew.id);
    const res = await rest(pilot, receipt);
    assert.equal(res.statusCode, 402, res.body);
    assert.deepEqual([json(res).error, json(res).cost_credits, json(res).credits], ['insufficient_credits', 12, 11]);
    assert.equal(await credits(pilot), 11);
    assert.deepEqual(await row(crew.id), crewBefore);
    assert.deepEqual(await shipOf(pilot), shipBefore);
    assert.equal(await leaveAt(pilot, receipt.dockedEntityId), null);
    await setCredits(pilot, 100);
    const paid = await rest(pilot, receipt);
    assert.equal(paid.statusCode, 200, paid.body);
    assert.equal(json(paid).docking.applied, true);
  });

  test('the rested cap holds and a resigned member is not revived', async () => {
    const pilot = await newPilot('RestCap');
    const rested = await addCrew(pilot, { crewClass: 'PILOT', quirkId: NEUTRAL, morale: 78 });
    const resigned = await addCrew(pilot, { crewClass: 'GUNNER', quirkId: NEUTRAL, morale: 0 });
    await setCredits(pilot, 100);
    const res = await rest(pilot, dockedFor(pilot, 20));
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(json(res).crew_morale.map((m) => [m.crewId, m.moraleBefore, m.morale, m.moraleGain]), [[rested.id, 80, 80, 0]]);
    assert.equal((await row(rested.id)).morale, 80);
    assert.equal((await row(resigned.id)).morale, 0);
    assert.equal(await credits(pilot), 88);
  });

  test('a captain with no crew can still stay the night', async () => {
    const pilot = await newPilot('RestAlone');
    await setCredits(pilot, 100);
    const res = await rest(pilot, dockedFor(pilot, 20));
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(json(res).crew_morale, []);
    assert.equal(await credits(pilot), 88);
  });

  test('needs a valid current receipt for this pilot and station, and refuses a locked-out station, uncharged', async () => {
    const pilot = await newPilot('RestProof');
    await setCredits(pilot, 100);
    const code = (res) => [res.statusCode, json(res).code ?? json(res).error];
    assert.deepEqual(code(await call(pilot, 'POST', '/game/captain/rest', {})), [403, 'docked_receipt_required']);
    assert.deepEqual(code(await rest(pilot, dockedFor('another-pilot', 20))), [403, 'docked_receipt_invalid']);
    assert.deepEqual(code(await rest(pilot, dockedReceipt(pilot, { issuedAtMs: Date.now() - 301_000, dockedAtMs: Date.now() - 302_000 }))),
      [403, 'docked_receipt_required']);
    assert.deepEqual(code(await rest(pilot, dockedFor(pilot, 20), { stationId: randomUUID() })), [403, 'docked_receipt_wrong_station']);
    const station = randomUUID();
    await app.prisma.stationLockout.create({ data: { playerId: pilot.id, stationId: station, tier: 3, until: new Date(Date.now() + 600_000) } });
    assert.deepEqual(code(await rest(pilot, dockedFor(pilot, 20, { dockedEntityId: station }))), [403, 'station_locked_out']);
    assert.equal(await credits(pilot), 100);
  });

  test('an unauthenticated call is refused', async () => {
    const res = await app.inject({ method: 'POST', url: '/game/captain/rest', payload: {} });
    assert.equal(res.statusCode, 401);
  });
});
