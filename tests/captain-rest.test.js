import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addCrew, app, call, closeApp, credits, dockedReceipt, json, newPilot, setCredits } from './helpers.js';
import { Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import { INN_STAY_CREDITS, innStayCredits } from '../src/lib/inn.js';
import { SHORE_LEAVE_COOLDOWN_MS } from '../src/config/crew.js';

before(async () => { await app.ready(); });
after(closeApp);

const MIN = 60_000;
const NEUTRAL = 'Q08';
const rest = (pilot, receipt, extra = {}) => call(pilot, 'POST', '/game/captain/rest', { dockedReceipt: receipt, ...extra });
const row = (id) => app.prisma.crewMember.findUnique({ where: { id } });
const shipOf = (pilot) => app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
const leaveAt = async (pilot, stationId) => {
  const ship = await shipOf(pilot);
  const leave = await app.prisma.crewShoreLeave.findUnique({ where: { spaceshipId_stationId: { spaceshipId: ship.id, stationId } } });
  return leave && Number(leave.lastLeaveAtMs);
};
// A receipt for a docking `minutes` ago at `stationId`, issued now: its own leave was taken then, so a stay is due.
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
    assert.equal(body.next_rest_at_ms, body.rested_at_ms + SHORE_LEAVE_COOLDOWN_MS);
    assert.equal(await leaveAt(pilot, receipt.dockedEntityId), body.rested_at_ms);
    const ship = await shipOf(pilot);
    assert.deepEqual([ship.flightMsSinceLeave, ship.lastLeaveStationId], [0, receipt.dockedEntityId]);
    assert.deepEqual(app.jwt.verify(body.token).ship_attributes, body.ship_attributes);
  });

  test('a second stay within the cooldown is refused uncharged, and so is one right after docking', async () => {
    const pilot = await newPilot('RestAgain');
    const crew = await addCrew(pilot, { crewClass: 'PILOT', quirkId: NEUTRAL, morale: 20 });
    await setCredits(pilot, 100);
    const receipt = dockedFor(pilot, 20);
    const first = json(await rest(pilot, receipt));
    const again = await rest(pilot, receipt);
    assert.equal(again.statusCode, 409, again.body);
    assert.equal(json(again).error, 'rest_cooldown');
    assert.equal(json(again).next_rest_at_ms, first.next_rest_at_ms);
    assert.ok(json(again).retry_after_ms > 0 && json(again).retry_after_ms <= SHORE_LEAVE_COOLDOWN_MS);
    assert.equal(await credits(pilot), 88);
    assert.equal((await row(crew.id)).morale, 50);

    // A docking just now takes its leave, so a stay cannot stack on it; the refusal records nothing.
    const shipBefore = await shipOf(pilot);
    const fresh = dockedReceipt(pilot, { dockedEntityId: randomUUID() });
    const soon = await rest(pilot, fresh);
    assert.equal(soon.statusCode, 409, soon.body);
    assert.equal(json(soon).error, 'rest_cooldown');
    assert.equal(json(soon).next_rest_at_ms, fresh.dockedAtMs + SHORE_LEAVE_COOLDOWN_MS);
    assert.equal(await credits(pilot), 88);
    assert.equal((await row(crew.id)).morale, 50);
    assert.deepEqual(await shipOf(pilot), shipBefore);
    assert.equal(await leaveAt(pilot, fresh.dockedEntityId), null);
  });

  test('the cooldown is per dock: a stay is allowed once it has run since the last leave there', async () => {
    const pilot = await newPilot('RestLater');
    await addCrew(pilot, { crewClass: 'PILOT', quirkId: NEUTRAL, morale: 20 });
    await setCredits(pilot, 100);
    const receipt = dockedFor(pilot, 20);
    assert.equal((await rest(pilot, receipt)).statusCode, 200);
    const ship = await shipOf(pilot);
    await app.prisma.crewShoreLeave.update({
      where: { spaceshipId_stationId: { spaceshipId: ship.id, stationId: receipt.dockedEntityId } },
      data: { lastLeaveAtMs: BigInt(Date.now() - SHORE_LEAVE_COOLDOWN_MS) }
    });
    const later = await rest(pilot, dockedReceipt(pilot, { dockedEntityId: receipt.dockedEntityId, dockedAtMs: receipt.dockedAtMs }));
    assert.equal(later.statusCode, 200, later.body);
    assert.equal(await credits(pilot), 76);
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
