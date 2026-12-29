// Shore pay (POST /game/crew/shore-pay): the paid stipend that lifts the crew above what free shore leave and the inn reach.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addCrew, app, call, closeApp, credits, dockedReceipt, json, newPilot, setCredits } from './helpers.js';
import { expectConforms } from './schema-conformance.js';
import { DockClass, Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import { QUIRKS, SHORE_PAY_COOLDOWN_MS } from '../src/config/crew.js';

before(async () => { await app.ready(); });
after(closeApp);

const URL = '/game/crew/shore-pay';
const MIN = 60_000;
const NEUTRAL = 'Q08';
const quirk = (key) => Object.values(QUIRKS).find((q) => q.key === key).id;
const pay = (pilot, receipt, extra = {}) => call(pilot, 'POST', URL, { dockedReceipt: receipt, ...extra });
const row = (id) => app.prisma.crewMember.findUnique({ where: { id } });
const morales = async (...members) => Promise.all(members.map(async (member) => (await row(member.id)).morale));
const shipOf = (pilot) => app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
const leaveKey = async (pilot, stationId) => ({ spaceshipId_stationId: { spaceshipId: (await shipOf(pilot)).id, stationId } });
const leaveRow = async (pilot, stationId) => app.prisma.crewShoreLeave.findUnique({ where: await leaveKey(pilot, stationId) });
const agePay = async (pilot, stationId, ms) => app.prisma.crewShoreLeave.update({
  where: await leaveKey(pilot, stationId), data: { lastShorePayAtMs: BigInt(Date.now() - ms) }
});
const gains = (body) => body.crew_morale.map((m) => [m.crewId, m.moraleBefore, m.morale, m.moraleGain]);

// A pilot with 1000 credits and the crew `members` aboard, each a PILOT-class neutral unless it says otherwise.
async function aboard(...members) {
  const pilot = await newPilot('ShorePay');
  await call(pilot, 'GET', '/ship/loadout'); // creates the ship row, also for a pilot with no crew
  await setCredits(pilot, 1000);
  const crew = [];
  for (const member of members) crew.push(await addCrew(pilot, { crewClass: 'PILOT', quirkId: NEUTRAL, ...member }));
  return { pilot, crew };
}

async function bought(pilot, receipt) {
  const res = await pay(pilot, receipt);
  assert.equal(res.statusCode, 200, res.body);
  return expectConforms(res, 'POST', URL);
}

async function refused(res, status, code) {
  assert.equal(res.statusCode, status, res.body);
  const body = await expectConforms(res, 'POST', URL);
  assert.equal(body.error, code);
  return body;
}

describe('where shore pay is sold', () => {
  test('comfortable and thriving docks sell it, at stations and at moon and planet outposts', async () => {
    for (const wealth of [Wealth.WEALTH_COMFORTABLE, Wealth.WEALTH_THRIVING]) {
      for (const dockClass of [DockClass.DOCK_CLASS_ORBITAL_STATION, DockClass.DOCK_CLASS_MOON_OUTPOST, DockClass.DOCK_CLASS_PLANET_OUTPOST]) {
        const { pilot, crew: [member] } = await aboard({ morale: 80 });
        const body = await bought(pilot, dockedReceipt(pilot, { wealth, dockClass }));
        assert.deepEqual([body.cost_credits, body.credits], [5, 995], `wealth ${wealth} class ${dockClass}`);
        assert.deepEqual(await morales(member), [90]);
      }
    }
  });

  test('any other wealth, unknown included, is 409 shore_pay_unavailable', async () => {
    for (const wealth of [Wealth.WEALTH_DESTITUTE, Wealth.WEALTH_STRUGGLING, Wealth.WEALTH_UNSPECIFIED, 99]) {
      const { pilot, crew: [member] } = await aboard({ morale: 80 });
      await refused(await pay(pilot, dockedReceipt(pilot, { wealth })), 409, 'shore_pay_unavailable');
      assert.equal(await credits(pilot), 1000, `wealth ${wealth}`);
      assert.deepEqual(await morales(member), [80]);
      assert.equal((await shipOf(pilot)).lastCrewDockedAtMs, null);
    }
  });
});

describe('POST /game/crew/shore-pay', () => {
  test('charges each member who gains by rank, up to 90, on top of the docking\'s free leave', async () => {
    const { pilot, crew: [low, rested, high, full] } = await aboard(
      { morale: 40 }, { crewClass: 'GUNNER', rank: 'ADEPT', morale: 80 }, { crewClass: 'DOCTOR', rank: 'MASTER', morale: 85 },
      { crewClass: 'SCIENCE', rank: 'MASTER', morale: 90 }
    );
    const receipt = dockedReceipt(pilot);
    const before = Date.now();
    const body = await bought(pilot, receipt);
    // The free leave the docking gave takes the first from 40 to 55; 85 to 90 costs the full Master price, and 90 nothing.
    assert.equal(body.docking.recovery, true);
    assert.deepEqual(gains(body), [[low.id, 55, 65, 10], [rested.id, 80, 90, 10], [high.id, 85, 90, 5]]);
    assert.deepEqual([body.cost_credits, body.credits], [35, 965]);
    assert.equal(await credits(pilot), 965);
    assert.deepEqual(await morales(low, rested, high, full), [65, 90, 90, 90]);
    assert.deepEqual(body.crew.map((m) => m.morale), [65, 90, 90, 90]);
    assert.ok(body.paid_at_ms >= before && body.paid_at_ms <= Date.now());
    assert.equal(body.next_shore_pay_at_ms, body.paid_at_ms + SHORE_PAY_COOLDOWN_MS);
    assert.equal(Number((await leaveRow(pilot, receipt.dockedEntityId)).lastShorePayAtMs), body.paid_at_ms);
    assert.deepEqual(app.jwt.verify(body.token).ship_attributes, body.ship_attributes);
    const ledger = await app.prisma.creditLedger.findMany({ where: { playerId: pilot.id, reason: 'SHORE_PAY' } });
    assert.deepEqual(ledger.map((entry) => [entry.amount, entry.referenceId]), [[-35, receipt.dockedEntityId]]);
  });

  test('Good-Natured adds 1, and the shore-leave quirks do not change the 10', async () => {
    const { pilot, crew: [kind] } = await aboard({ morale: 40, quirkId: quirk('GOOD_NATURED') });
    assert.deepEqual(gains(await bought(pilot, dockedReceipt(pilot))), [[kind.id, 56, 67, 11]]);

    const others = await aboard(
      { morale: 80, quirkId: quirk('GROUCHY') },
      { crewClass: 'GUNNER', morale: 80, quirkId: quirk('SPARTAN') },
      { crewClass: 'DOCTOR', morale: 80, quirkId: quirk('HOME_BOUND'), homeFactionId: 'alpha' }
    );
    const body = await bought(others.pilot, dockedReceipt(others.pilot, { dockClass: DockClass.DOCK_CLASS_MOON_OUTPOST }));
    assert.deepEqual(body.crew_morale.map((m) => m.moraleGain), [10, 10, 10]);
  });

  test('an active Master Chef raises the limit to 100', async () => {
    const chef = { crewClass: 'CHEF', rank: 'MASTER' };
    const { pilot, crew: [galley, member] } = await aboard({ ...chef, morale: 95 }, { morale: 90 });
    const body = await bought(pilot, dockedReceipt(pilot));
    assert.deepEqual(gains(body), [[galley.id, 95, 100, 5], [member.id, 90, 100, 10]]);
    // The Master Chef at 20, the Novice at 5.
    assert.equal(body.cost_credits, 25);

    for (const inactive of [{ ...chef, rank: 'ADEPT' }, { ...chef, detainedUntil: new Date(Date.now() + 10 * MIN) }]) {
      const without = await aboard({ ...inactive, morale: 90 }, { morale: 85 });
      assert.deepEqual(gains(await bought(without.pilot, dockedReceipt(without.pilot))), [[without.crew[1].id, 85, 90, 5]]);
    }
  });

  test('resigned, detained and standby members get nothing and cost nothing', async () => {
    const { pilot, crew: [working, resigned, held] } = await aboard(
      { morale: 80 }, { crewClass: 'GUNNER', morale: 0 },
      { crewClass: 'DOCTOR', morale: 80, detainedUntil: new Date(Date.now() + 10 * MIN) }
    );
    const standby = await addCrew(pilot, { crewClass: 'SCIENCE', quirkId: NEUTRAL, morale: 80, status: 'STANDBY', spaceshipId: null });
    const body = await bought(pilot, dockedReceipt(pilot));
    assert.deepEqual(gains(body), [[working.id, 80, 90, 10]]);
    assert.equal(body.cost_credits, 5);
    assert.deepEqual(await morales(working, resigned, held, standby), [90, 0, 80, 80]);
  });

  test('a balance that does not cover everybody pays nobody and changes nothing', async () => {
    const { pilot, crew: [first, second] } = await aboard({ morale: 40 }, { crewClass: 'GUNNER', rank: 'MASTER', morale: 80 });
    await setCredits(pilot, 24);
    const receipt = dockedReceipt(pilot);
    const shipBefore = await shipOf(pilot);
    const body = await refused(await pay(pilot, receipt), 402, 'insufficient_credits');
    assert.deepEqual([body.cost_credits, body.credits], [25, 24]);
    assert.equal(await credits(pilot), 24);
    assert.deepEqual(await morales(first, second), [40, 80]);
    assert.deepEqual(await shipOf(pilot), shipBefore);
    assert.equal(await leaveRow(pilot, receipt.dockedEntityId), null);
  });

  test('409 shore_pay_not_needed when no member would gain, and the docking is not recorded', async () => {
    for (const members of [[], [{ morale: 90 }]]) {
      const { pilot } = await aboard(...members);
      await refused(await pay(pilot, dockedReceipt(pilot)), 409, 'shore_pay_not_needed');
      assert.equal(await credits(pilot), 1000);
      assert.equal((await shipOf(pilot)).lastCrewDockedAtMs, null);
    }
  });

  test('is sold once per docking, and not within 15 minutes of the last at that dock', async () => {
    const { pilot, crew: [member] } = await aboard({ morale: 80 });
    const stationId = randomUUID();
    const receipt = dockedReceipt(pilot, { dockedEntityId: stationId, dockedAtMs: Date.now() - 20 * MIN });
    const first = await bought(pilot, receipt);
    const lower = () => app.prisma.crewMember.update({ where: { id: member.id }, data: { morale: 80 } });
    await lower();

    const again = await refused(await pay(pilot, receipt), 409, 'shore_pay_cooldown');
    assert.equal(again.next_shore_pay_at_ms, first.next_shore_pay_at_ms);

    // The wait is over, but this is still the docking it was bought in.
    await agePay(pilot, stationId, 16 * MIN);
    await refused(await pay(pilot, receipt), 409, 'shore_pay_cooldown');

    // A new docking inside the wait is refused too.
    await agePay(pilot, stationId, 5 * MIN);
    await refused(await pay(pilot, dockedReceipt(pilot, { dockedEntityId: stationId, dockedAtMs: Date.now() - MIN })), 409, 'shore_pay_cooldown');
    assert.equal(await credits(pilot), 995);
    assert.deepEqual(await morales(member), [80]);

    // A new docking after it sells again.
    await agePay(pilot, stationId, 16 * MIN);
    await bought(pilot, dockedReceipt(pilot, { dockedEntityId: stationId, dockedAtMs: Date.now() - MIN }));
    assert.equal(await credits(pilot), 990);
  });

  test('neither starts nor waits on the free leave\'s or the inn\'s cooldown, and leaves the flight counted', async () => {
    const { pilot, crew: [member] } = await aboard({ morale: 40 });
    await app.prisma.spaceship.update({ where: { id: (await shipOf(pilot)).id }, data: { flightMsSinceLeave: 30 * MIN } });
    const receipt = dockedReceipt(pilot);
    const leave = await call(pilot, 'POST', '/game/crew/shore-leave', { dockedReceipt: receipt });
    assert.equal(leave.statusCode, 200, leave.body);
    const rest = await call(pilot, 'POST', '/game/captain/rest', { dockedReceipt: receipt });
    assert.equal(rest.statusCode, 200, rest.body);
    const stayed = await leaveRow(pilot, receipt.dockedEntityId);
    await app.prisma.spaceship.update({ where: { id: (await shipOf(pilot)).id }, data: { flightMsSinceLeave: 30 * MIN } });

    const body = await bought(pilot, receipt);
    assert.deepEqual(gains(body), [[member.id, 70, 80, 10]]);
    const paid = await leaveRow(pilot, receipt.dockedEntityId);
    assert.deepEqual([paid.lastLeaveAtMs, paid.lastInnStayAtMs], [stayed.lastLeaveAtMs, stayed.lastInnStayAtMs]);
    assert.equal((await shipOf(pilot)).flightMsSinceLeave, 30 * MIN);

    // Shore pay first, then a night at the inn at the same dock.
    const other = await aboard({ morale: 80 });
    const there = dockedReceipt(other.pilot);
    await bought(other.pilot, there);
    const night = await call(other.pilot, 'POST', '/game/captain/rest', { dockedReceipt: there });
    assert.equal(night.statusCode, 200, night.body);
    assert.deepEqual(await morales(other.crew[0]), [90]);
  });

  test('the inn and free leave still give nothing at 80', async () => {
    const { pilot, crew: [member] } = await aboard({ morale: 80 });
    const receipt = dockedReceipt(pilot);
    const leave = await call(pilot, 'POST', '/game/crew/shore-leave', { dockedReceipt: receipt });
    assert.equal(leave.statusCode, 200, leave.body);
    const rest = await call(pilot, 'POST', '/game/captain/rest', { dockedReceipt: receipt });
    assert.equal(rest.statusCode, 200, rest.body);
    assert.deepEqual(json(rest).crew_morale.map((m) => m.moraleGain), [0]);
    assert.deepEqual(await morales(member), [80]);
  });
});
