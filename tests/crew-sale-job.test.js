// The chart and cargo sales of one docking are one job for the crew's morale and idle streak, and a docking answer
// says when the dock next gives free leave.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, sign } from 'node:crypto';
import { addCrew, app, call, closeApp, dockedReceipt, json, newPilot, rtseKey, setCredits, undockReceipt } from './helpers.js';
import { canonicalSaleRecordPayload } from '../src/lib/cargo.js';
import { SHORE_LEAVE_COOLDOWN_MS } from '../src/config/crew.js';
import { SETTLEMENT, settleSaleJob } from '../src/config/crew-morale.js';

before(async () => { await app.ready(); });
after(async () => { await closeApp(); });

const MIN = 60_000;
// Q08 moves no morale numbers: +4 used, -6 idle past two, -25 deferred. A first station leave is +15, up to 80.
const NEUTRAL = 'Q08';
const row = (member) => app.prisma.crewMember.findUnique({ where: { id: member.id } });
const stored = async (member) => {
  const { morale, unutilizedStreak } = await row(member);
  return [morale, unutilizedStreak];
};

async function planetChart(pilot) {
  const planetId = randomUUID();
  await app.prisma.planetChart.create({ data: {
    playerId: pilot.id, planetId, systemH3: '8828308283fffff', completedAtMs: BigInt(Date.now()), signature: 'x', surveyJson: {}
  } });
  return { planetId };
}

async function systemChart(pilot, systemH3 = '8828308283fffff') {
  await app.prisma.systemChart.create({ data: {
    playerId: pilot.id, systemH3, totalBodiesCharted: 1, chartedAtMs: BigInt(Date.now()), signature: 'x'
  } });
  return { systemH3 };
}

async function sellChart(pilot, chart, proof, extra = {}) {
  const res = await call(pilot, 'POST', '/game/charts/sell', { ...chart, dockedReceipt: proof, ...extra });
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
}

// Sells ore from a fresh cargo lease, with `receipt` when given.
async function sellOre(pilot, receipt) {
  const { cargo } = json(await call(pilot, 'POST', '/game/cargo/lease'));
  const fields = {
    pilotId: pilot.id, stationId: receipt?.dockedEntityId ?? randomUUID(),
    items: [{ resourceType: 'TITANIUM', unitsMilli: 12500, grade: 4, purityBp: 8000 }],
    totalCredits: 1000, soldAtMs: Date.now(), nonce: randomBytes(16).toString('base64'),
    leaseId: cargo.lease_id, sessionId: randomUUID(), seq: 1, remaining: []
  };
  const saleRecord = { ...fields, signature: sign(null, canonicalSaleRecordPayload(fields), rtseKey).toString('base64') };
  const res = await call(pilot, 'POST', '/game/cargo/sell', { saleRecord, ...(receipt && { dockedReceipt: receipt }) });
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
}

async function pilotWith(crewClass, overrides = {}) {
  const pilot = await newPilot('SaleJob');
  const crew = await addCrew(pilot, { crewClass, quirkId: NEUTRAL, morale: 60, unutilizedStreak: 2, ...overrides });
  return { pilot, crew };
}

const morales = (body) => (body.crew_morale ?? []).map((effect) => [effect.moraleBefore, effect.morale]);

describe('the sales of one docking', () => {
  test('planet charts before and after a system chart count the Navigator as used, once', async () => {
    const { pilot, crew } = await pilotWith('NAVIGATOR');
    const receipt = dockedReceipt(pilot);
    const first = await sellChart(pilot, await planetChart(pilot), receipt);
    assert.deepEqual(morales(first), [[75, 69]]);
    const second = await sellChart(pilot, await systemChart(pilot), receipt);
    assert.deepEqual(morales(second), [[69, 79]]);
    const third = await sellChart(pilot, await planetChart(pilot), receipt);
    assert.deepEqual(morales(third), []);
    assert.deepEqual(await stored(crew), [79, 0]);
  });

  test('the system chart first ends the same', async () => {
    const { pilot, crew } = await pilotWith('NAVIGATOR');
    const receipt = dockedReceipt(pilot);
    await sellChart(pilot, await systemChart(pilot), receipt);
    await sellChart(pilot, await planetChart(pilot), receipt);
    await sellChart(pilot, await planetChart(pilot), receipt);
    assert.deepEqual(await stored(crew), [79, 0]);
  });

  test('a chart and an ore sale mixed, in either order, count a Quartermaster as used, with or without a receipt on the ore', async () => {
    const chartFirst = await pilotWith('QUARTERMASTER');
    const receipt = dockedReceipt(chartFirst.pilot);
    await sellChart(chartFirst.pilot, await planetChart(chartFirst.pilot), receipt);
    assert.deepEqual(await stored(chartFirst.crew), [69, 3]);
    await sellOre(chartFirst.pilot); // the same stop
    assert.deepEqual(await stored(chartFirst.crew), [79, 0]);

    const oreFirst = await pilotWith('QUARTERMASTER');
    const proof = dockedReceipt(oreFirst.pilot);
    await sellOre(oreFirst.pilot, proof);
    await sellChart(oreFirst.pilot, await planetChart(oreFirst.pilot), proof);
    await sellOre(oreFirst.pilot);
    assert.deepEqual(await stored(oreFirst.crew), [79, 0]);
  });

  test('ore sales after a recorded undock are a new job, not part of the docking left behind', async () => {
    const { pilot, crew } = await pilotWith('NAVIGATOR');
    const receipt = dockedReceipt(pilot, { dockedAtMs: Date.now() - 10_000 });
    await sellChart(pilot, await planetChart(pilot), receipt);
    assert.deepEqual(await stored(crew), [69, 3]);
    const res = await call(pilot, 'POST', '/game/ship/undock', { undockReceipt: undockReceipt(pilot, {
      stationEntityId: receipt.dockedEntityId, dockedAtMs: receipt.dockedAtMs, undockedAtMs: receipt.dockedAtMs + 1000
    }) });
    assert.equal(res.statusCode, 200, res.body);
    await sellOre(pilot);
    await sellOre(pilot);
    assert.deepEqual(await stored(crew), [63, 4]);
  });

  test('ore sold before its docking is recorded is one job with the chart sold after it there', async () => {
    const { pilot, crew } = await pilotWith('NAVIGATOR');
    const left = dockedReceipt(pilot, { dockedAtMs: Date.now() - 10_000 });
    await sellChart(pilot, await planetChart(pilot), left);
    const res = await call(pilot, 'POST', '/game/ship/undock', { undockReceipt: undockReceipt(pilot, {
      stationEntityId: left.dockedEntityId, dockedAtMs: left.dockedAtMs, undockedAtMs: left.dockedAtMs + 1000
    }) });
    assert.equal(res.statusCode, 200, res.body);
    await sellOre(pilot);
    assert.deepEqual(await stored(crew), [63, 4]);
    // The first chart records the docking: nothing more for the idle member.
    await sellChart(pilot, await planetChart(pilot), dockedReceipt(pilot));
    assert.deepEqual((await stored(crew))[1], 4);
    assert.equal((await row(crew)).saleIdleLoss, 6);
  });

  test('ore sales with no docking or undock on record are one job', async () => {
    const { pilot, crew } = await pilotWith('NAVIGATOR');
    for (let i = 0; i < 3; i++) await sellOre(pilot);
    assert.deepEqual(await stored(crew), [54, 3]);
  });

  test('an idle member counts once in each of two dockings', async () => {
    const { pilot, crew } = await pilotWith('NAVIGATOR', { morale: 40, unutilizedStreak: 1 });
    const earlier = dockedReceipt(pilot, { dockedAtMs: Date.now() - 10_000 });
    for (let i = 0; i < 3; i++) await sellChart(pilot, await planetChart(pilot), earlier);
    assert.deepEqual(await stored(crew), [55, 2]);
    const later = dockedReceipt(pilot);
    for (let i = 0; i < 3; i++) await sellChart(pilot, await planetChart(pilot), later);
    assert.deepEqual(await stored(crew), [64, 3]);
  });

  test('deferred pay still costs each sale, and the first paid sale that uses the member gains once', async () => {
    const { pilot, crew } = await pilotWith('NAVIGATOR');
    const receipt = dockedReceipt(pilot);
    await sellChart(pilot, await systemChart(pilot), receipt, { deferCrewPay: true });
    assert.deepEqual(await stored(crew), [50, 0]);
    await sellChart(pilot, await systemChart(pilot, '8828308281fffff'), receipt);
    await sellChart(pilot, await systemChart(pilot, '8828308285fffff'), receipt);
    await sellChart(pilot, await planetChart(pilot), receipt, { deferCrewPay: true });
    assert.deepEqual(await stored(crew), [29, 0]);
  });
});

describe('settleSaleJob', () => {
  const ctx = { weaponsTier: 0, subsystemUse: 0, activeCrew: 1 };
  const system = { kind: SETTLEMENT.CHART_SALE, chart: 'SYSTEM' };

  test('a member who has resigned gets neither the idle loss back nor a gain', () => {
    const member = {
      crewClass: 'NAVIGATOR', quirkId: NEUTRAL, morale: 0, unutilizedStreak: 3,
      saleDockedAtMs: 5n, saleUsed: false, saleGained: false, saleIdleLoss: 6
    };
    const out = settleSaleJob(member, system, ctx, { deferred: false, traits: [], dockedAtMs: 5n });
    assert.deepEqual([out.morale, out.unutilizedStreak, out.sale.saleGained], [0, 0, false]);
  });
});

describe('when a dock next gives free leave', () => {
  const shore = async (pilot, receipt) => {
    const res = await call(pilot, 'POST', '/game/crew/shore-leave', { dockedReceipt: receipt });
    assert.equal(res.statusCode, 200, res.body);
    return json(res).docking;
  };
  const leave = (docking) => [docking.applied, docking.nextLeaveAtMs];

  test('every answer names the time, applied or not', async () => {
    const pilot = await newPilot('NextLeave');
    await addCrew(pilot, { quirkId: NEUTRAL });
    const station = randomUUID();
    const at = (dockedAtMs, dockedEntityId = station) => dockedReceipt(pilot, { dockedAtMs, dockedEntityId });
    const first = Date.now() - 2 * MIN;
    const next = first + SHORE_LEAVE_COOLDOWN_MS;

    assert.deepEqual(leave(await shore(pilot, at(first))), [true, next]);
    assert.deepEqual(leave(await shore(pilot, at(first))), [false, next]);
    assert.deepEqual(leave(await shore(pilot, at(first + MIN))), [true, next]);
    assert.deepEqual(leave(await shore(pilot, at(first, randomUUID()))), [false, undefined]);
  });

  test('an inn stay counts as the last leave there', async () => {
    const pilot = await newPilot('NextLeaveInn');
    await setCredits(pilot, 1000);
    const res = await call(pilot, 'POST', '/game/captain/rest', { dockedReceipt: dockedReceipt(pilot) });
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.equal(body.docking.nextLeaveAtMs, body.next_rest_at_ms);
  });
});
