import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, sign } from 'node:crypto';
import { app, call, closeApp, credits, dockedReceipt, json, newPilot, rtseKey, setCredits } from './helpers.js';
import { canonicalCargoManifestPayload } from '../src/lib/cargo.js';
import { mergeLots, planRefine } from '../src/lib/refine.js';
import { planExportClearance } from '../src/lib/export-toll.js';
import { isMinedResource } from '../src/config/cargo.js';

const SYSTEM = '8828308281fffff';
const ORIGIN = { originSystemH3: SYSTEM, originFactionId: 'alpha', customsStatus: 'UNLICENSED_POACHED' };
const STORED_ORIGIN = { origin_system_h3: SYSTEM, origin_faction_id: 'alpha', customs_status: 'UNLICENSED_POACHED' };
const stored = (resource_type, units_milli, purity_bp, extra = {}) => ({ resource_type, units_milli, grade: 1, purity_bp, ...extra });

describe('the refining rules', () => {
  test('regolith becomes metal at 85 % purity, raw volume x yield x raw purity', () => {
    const plan = planRefine([stored('REGOLITH_IRON', 20_000, 6500, STORED_ORIGIN)], ['REGOLITH_IRON'], 5000);
    assert.deepEqual(plan.outputs, [stored('IRON', 6500, 8500, STORED_ORIGIN)]);
    assert.deepEqual([plan.feeCredits, plan.durationMs, plan.remaining], [20, 600_000, []]);
    for (const [raw, metal] of [['REGOLITH_ALUMINUM', 'ALUMINUM'], ['REGOLITH_TITANIUM', 'TITANIUM'], ['REGOLITH_SILICON', 'SILICON']]) {
      assert.equal(planRefine([stored(raw, 1000, 7000)], [raw], 6000).outputs[0].resource_type, metal);
    }
  });

  test('other mined ore refines to 97 %, and no lot loses purity', () => {
    const lots = [stored('FERRITE', 10_000, 9000), stored('WATER', 1000, 8000), stored('FERRITE', 5000, 9700), stored('FERRITE', 5000, 9900)];
    const plan = planRefine(lots, ['FERRITE', 'WATER'], 7500);
    assert.deepEqual(plan.outputs, [stored('FERRITE', 6750, 9700), stored('WATER', 600, 9700)]);
    assert.deepEqual(plan.remaining, [lots[2], lots[3]]);
    // Regolith a harvester boosted past 85 % keeps its purity.
    assert.equal(planRefine([stored('REGOLITH_IRON', 1000, 9000)], ['REGOLITH_IRON'], 5000).outputs[0].purity_bp, 9000);
  });

  test('only the named types are taken; a lot whose output rounds to nothing stays and is not charged', () => {
    const lots = [stored('REGOLITH_IRON', 1, 5000), stored('REGOLITH_IRON', 1001, 7000), stored('TITANIUM', 500, 8000)];
    const plan = planRefine(lots, ['REGOLITH_IRON'], 5000);
    assert.deepEqual(plan.remaining, [lots[0], lots[2]]);
    // 1.001 m3 of raw input: 2 cr, rounded up from the sum, and 30 s per m3.
    assert.deepEqual([plan.feeCredits, plan.durationMs], [2, 30_030]);
    assert.equal(plan.outputs[0].units_milli, 350);
  });

  test('provenance keeps lots apart, and equal stacks merge', () => {
    const other = { ...STORED_ORIGIN, customs_status: 'DOMESTIC_OR_FREE' };
    const merged = mergeLots([stored('IRON', 100, 8500, STORED_ORIGIN)], [stored('IRON', 200, 8500, other), stored('IRON', 300, 8500, STORED_ORIGIN)]);
    assert.deepEqual(merged, [stored('IRON', 400, 8500, STORED_ORIGIN), stored('IRON', 200, 8500, other)]);
  });

  test('trade goods, artifacts and unlisted cargo are not refinable', () => {
    for (const type of ['TRADE_GOODS', 'PRECURSOR_ARTIFACT', 'XENON_ISOTOPE', 'UNLISTED_ORE', 'constructor']) {
      assert.equal(isMinedResource(type), false, type);
    }
    for (const type of ['FERRITE', 'IRON', 'LIQUID_OXYGEN', 'REGOLITH_SILICON', 'ALUMINUM', 'SILICON']) {
      assert.equal(isMinedResource(type), true, type);
    }
  });
});

// The engine's price curve f(p) = p * (1 + 1.5 * ((p - 0.5) / 0.5)^6), seen through the export toll's value of
// 1000 m3 of grade 0 cargo.
describe('cargo valuation', () => {
  const value = (resource_type, purity_bp) => planExportClearance(
    [{ resource_type, units_milli: 1_000_000, grade: 0, purity_bp, ...STORED_ORIGIN, customs_status: 'DOMESTIC_OR_FREE' }],
    { systemH3: SYSTEM, factionId: 'alpha', standing: 0, activeColors: null }
  ).valueCredits;

  test('mined resources follow the curve', () => {
    // FERRITE is 20 cr: f is 0.5, 0.76758, 1.25389, 2.30548 and 2.5.
    assert.deepEqual([5000, 7500, 9000, 9900, 10_000].map((bp) => value('FERRITE', bp)), [10_000, 15_352, 25_078, 46_110, 50_000]);
    assert.equal(value('REGOLITH_IRON', 10_000), 17_500);
    // Below 50 % the price is linear.
    assert.equal(value('FERRITE', 4000), 8000);
  });

  test('trade goods and away-team recoveries stay linear', () => {
    assert.equal(value('TRADE_GOODS', 9000), 135_000);
    assert.equal(value('PRECURSOR_ARTIFACT', 9000), 9000);
  });
});

// 1000 m3 at the worst refiner (yield 50 %), over the purities a harvester can draw from a moon (50 to 85 %).
describe('moon ore balance', () => {
  const marketValue = (lots) => planExportClearance(
    lots, { systemH3: SYSTEM, factionId: 'alpha', standing: 0, activeColors: null }
  ).valueCredits;

  test('refining pays more than selling the regolith raw, fee included', () => {
    for (const type of ['REGOLITH_IRON', 'REGOLITH_ALUMINUM', 'REGOLITH_TITANIUM', 'REGOLITH_SILICON']) {
      for (const purity of [5000, 6500, 7500, 8500]) {
        const lots = [stored(type, 1_000_000, purity, { ...STORED_ORIGIN, customs_status: 'DOMESTIC_OR_FREE' })];
        const { outputs, feeCredits } = planRefine(lots, [type], 5000);
        assert.ok(marketValue(outputs) - feeCredits > marketValue(lots), `${type} at ${purity} bp`);
      }
    }
  });
});

const manifestFor = (pilot, leaseId, sessionId, seq, lots) => {
  const fields = { pilotId: pilot.id, leaseId, sessionId, seq, lots, issuedAtMs: Date.now() };
  return { ...fields, signature: sign(null, canonicalCargoManifestPayload(fields), rtseKey).toString('base64') };
};

async function stockHold(pilot, lots) {
  const leased = await call(pilot, 'POST', '/game/cargo/lease');
  assert.equal(leased.statusCode, 200, leased.body);
  const session = { leaseId: json(leased).cargo.lease_id, sessionId: randomUUID() };
  const res = await call(pilot, 'POST', '/game/cargo/manifest', { manifest: manifestFor(pilot, session.leaseId, session.sessionId, 1, lots) });
  assert.equal(res.statusCode, 200, res.body);
  return session;
}

const refiner = (pilot, stationId, overrides = {}) => dockedReceipt(pilot, { dockedEntityId: stationId, refinerYieldBp: 6000, ...overrides });
const dropOff = (pilot, receipt, resourceTypes) => call(pilot, 'POST', '/game/cargo/refine', { dockedReceipt: receipt, resourceTypes });
const collect = (pilot, receipt, jobId) => call(pilot, 'POST', '/game/cargo/refine/collect', { dockedReceipt: receipt, jobId });
const hold = async (pilot) => json(await call(pilot, 'GET', '/game/cargo')).lots;
const jobs = async (pilot) => json(await call(pilot, 'GET', '/game/cargo/refine')).jobs;
const finish = (jobId) => app.prisma.refineJob.update({ where: { id: jobId }, data: { readyAt: new Date(Date.now() - 1000) } });
const raw = (unitsMilli, extra = {}) => ({ resourceType: 'REGOLITH_IRON', unitsMilli, grade: 1, purityBp: 6500, ...ORIGIN, ...extra });

describe('refine jobs', () => {
  before(async () => { await app.ready(); });
  after(async () => { await closeApp(); });

  test('drop off charges the fee and takes the ore; collecting later adds the metal once', async () => {
    const pilot = await newPilot('Refiner');
    await setCredits(pilot, 100);
    const session = await stockHold(pilot, [raw(10_000), { resourceType: 'FERRITE', unitsMilli: 1000, grade: 2, purityBp: 8000 }]);
    const station = randomUUID();
    const before = Date.now();
    const res = await dropOff(pilot, refiner(pilot, station), ['REGOLITH_IRON']);
    assert.equal(res.statusCode, 200, res.body);
    const { job, credits: balance, cargo, token } = json(res);
    assert.equal(balance, 90);
    assert.equal(await credits(pilot), 90);
    assert.equal(job.yield_bp, 6000);
    assert.ok(job.ready_at_ms >= before + 300_000 && job.ready_at_ms <= Date.now() + 300_000);
    assert.deepEqual(job.output_lots, [stored('IRON', 3900, 8500, STORED_ORIGIN)]);
    assert.deepEqual(cargo.lots.map((l) => l.resource_type), ['FERRITE']);
    assert.deepEqual(app.jwt.verify(token).cargo, { lease_id: cargo.lease_id, lots: cargo.lots });
    assert.deepEqual((await jobs(pilot)).map((j) => j.job_id), [job.job_id]);

    // The old engine session is fenced, so it cannot put the ore back.
    const stale = await call(pilot, 'POST', '/game/cargo/manifest', { manifest: manifestFor(pilot, session.leaseId, session.sessionId, 2, [raw(10_000)]) });
    assert.equal(json(stale).code, 'cargo_superseded', stale.body);
    assert.deepEqual((await hold(pilot)).map((l) => l.resource_type), ['FERRITE']);

    const early = await collect(pilot, refiner(pilot, station), job.job_id);
    assert.equal(early.statusCode, 409, early.body);
    assert.equal(json(early).code, 'refine_not_ready');

    await finish(job.job_id);
    const elsewhere = await collect(pilot, refiner(pilot, randomUUID()), job.job_id);
    assert.equal(json(elsewhere).code, 'refine_wrong_station', elsewhere.body);
    const stranger = await newPilot('Stranger');
    assert.equal((await collect(stranger, refiner(stranger, station), job.job_id)).statusCode, 404);

    const done = await collect(pilot, refiner(pilot, station), job.job_id);
    assert.equal(done.statusCode, 200, done.body);
    assert.deepEqual(json(done).cargo.lots[1], stored('IRON', 3900, 8500, STORED_ORIGIN));
    assert.deepEqual(app.jwt.verify(json(done).token).cargo.lots, json(done).cargo.lots);
    const again = await collect(pilot, refiner(pilot, station), job.job_id);
    assert.equal(json(again).code, 'refine_job_collected', again.body);
    assert.deepEqual(await jobs(pilot), []);
    assert.equal((await hold(pilot)).length, 2);
  });

  test('refuses without a signed refiner, an engine yield, refinable cargo or the fee, changing nothing', async () => {
    const pilot = await newPilot('Refused');
    await setCredits(pilot, 9);
    await stockHold(pilot, [raw(10_000), { resourceType: 'TRADE_GOODS', unitsMilli: 1000, grade: 1, purityBp: 10_000 }]);
    const station = randomUUID();
    const code = async (promise, status, expected) => {
      const res = await promise;
      assert.equal(res.statusCode, status, res.body);
      assert.equal(json(res).code, expected);
    };
    await code(dropOff(pilot, undefined, ['REGOLITH_IRON']), 403, 'docked_receipt_required');
    await code(dropOff(pilot, dockedReceipt(pilot), ['REGOLITH_IRON']), 409, 'no_refiner');
    // A yield the client states rather than the engine signed does not verify.
    await code(dropOff(pilot, { ...dockedReceipt(pilot), refinerYieldBp: 7500 }, ['REGOLITH_IRON']), 403, 'docked_receipt_invalid');
    await code(dropOff(pilot, { ...refiner(pilot, station), refinerYieldBp: 7500 }, ['REGOLITH_IRON']), 403, 'docked_receipt_invalid');
    await code(dropOff(pilot, refiner(pilot, station), ['TRADE_GOODS']), 409, 'not_refinable');
    await code(dropOff(pilot, refiner(pilot, station), ['PRECURSOR_ARTIFACT']), 409, 'not_refinable');
    await code(dropOff(pilot, refiner(pilot, station), ['NICKEL']), 409, 'nothing_to_refine');
    await code(dropOff(pilot, refiner(pilot, station), ['REGOLITH_IRON']), 402, 'refine_fee_unaffordable');
    assert.equal(await credits(pilot), 9);
    assert.equal((await hold(pilot)).length, 2);
    assert.deepEqual(await jobs(pilot), []);
  });

  test('a collection that does not fit the hold waits', async () => {
    const pilot = await newPilot('Full');
    await setCredits(pilot, 100);
    await stockHold(pilot, [raw(10_000)]);
    const station = randomUUID();
    const { job } = json(await dropOff(pilot, refiner(pilot, station), ['REGOLITH_IRON']));
    await finish(job.job_id);
    // A Tier 1 hold takes 20 m3; 19 m3 leaves no room for 3.9.
    await stockHold(pilot, [{ resourceType: 'FERRITE', unitsMilli: 19_000, grade: 1, purityBp: 8000 }]);
    const res = await collect(pilot, refiner(pilot, station), job.job_id);
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(json(res).code, 'cargo_hold_full');
    assert.deepEqual((await jobs(pilot)).map((j) => j.job_id), [job.job_id]);
    assert.equal((await hold(pilot)).length, 1);
  });
});
