import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, sign } from 'node:crypto';
import { addCrew, app, call, closeApp, credits, dockedReceipt, json, newPilot, rtseKey, setCredits } from './helpers.js';
import { canonicalCargoManifestPayload, canonicalSaleRecordPayload } from '../src/lib/cargo.js';
import { boughtLot, orePriceCredits } from '../src/lib/ore-purchase.js';
import { Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';

const SYSTEM = '8828308281fffff';
const IRON = { resourceType: 'IRON', grade: 1, purityBp: 6000, unitsMilli: 20_000, priceMillicreditsPerM3: 13_183 };
const SILICON = { resourceType: 'SILICON', grade: 1, purityBp: 6000, unitsMilli: 20_000, priceMillicreditsPerM3: 9_001 };

const destitute = (pilot, overrides = {}) =>
  dockedReceipt(pilot, { wealth: Wealth.WEALTH_DESTITUTE, oreOffers: [IRON, SILICON], ...overrides });
const buy = (pilot, receipt, unitsMilli, offerIndex = 0) =>
  call(pilot, 'POST', '/game/cargo/buy', { dockedReceipt: receipt, offerIndex, unitsMilli });
const hold = async (pilot) => json(await call(pilot, 'GET', '/game/cargo')).lots;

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

// The pilot quirk that raises ore sales by 6 %.
async function makeShrewd(pilot) {
  await call(pilot, 'GET', '/ship/loadout'); // creates the ship and its captain
  await app.prisma.captain.updateMany({ where: { playerId: pilot.id }, data: { quirkId: 'PQ_SHREWD_FACTOR' } });
}

describe('the ore purchase rules', () => {
  test('a purchase costs the price per m3 times the volume, rounded up', () => {
    assert.equal(orePriceCredits(IRON, 20_000), 264); // 263.66
    assert.equal(orePriceCredits(IRON, 1), 1);
    assert.equal(orePriceCredits({ priceMillicreditsPerM3: 1000 }, 3000), 3);
    assert.equal(orePriceCredits({ priceMillicreditsPerM3: 1000 }, 3001), 4);
  });

  test('a bought lot is domestic ore of the dock, its faction the governing one or independent', () => {
    const lot = boughtLot(IRON, 500, { systemH3: SYSTEM, controllingFactionId: 'beta' });
    assert.deepEqual(lot, {
      resource_type: 'IRON', units_milli: 500, grade: 1, purity_bp: 6000,
      origin_system_h3: SYSTEM, origin_faction_id: 'beta', customs_status: 'DOMESTIC_OR_FREE'
    });
    assert.equal(boughtLot(IRON, 500, { systemH3: SYSTEM, controllingFactionId: '' }).origin_faction_id, 'independent');
  });
});

describe('POST /game/cargo/buy', () => {
  before(async () => { await app.ready(); });
  after(async () => { await closeApp(); });

  test('charges the signed price and stows the lot in a new lease, fencing the old session', async () => {
    const pilot = await newPilot('OreBuyer');
    await setCredits(pilot, 1000);
    const session = await stockHold(pilot, [{ resourceType: 'WATER', unitsMilli: 1000, grade: 1, purityBp: 8000 }]);

    const res = await buy(pilot, destitute(pilot), 10_000);
    assert.equal(res.statusCode, 200, res.body);
    const { purchase, credits: balance, cargo, token } = json(res);
    assert.equal(purchase.cost_credits, 132); // 131.83
    assert.equal(balance, 868);
    assert.equal(await credits(pilot), 868);
    assert.deepEqual(cargo.lots[1], boughtLot(IRON, 10_000, { systemH3: SYSTEM, controllingFactionId: '' }));
    assert.deepEqual(app.jwt.verify(token).cargo, { lease_id: cargo.lease_id, lots: cargo.lots });

    const stale = await call(pilot, 'POST', '/game/cargo/manifest', { manifest: manifestFor(pilot, session.leaseId, session.sessionId, 2, []) });
    assert.equal(json(stale).code, 'cargo_superseded', stale.body);

    // The offer is not depleted, and the same ore stacks.
    const again = await buy(pilot, destitute(pilot), 5000);
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(json(again).cargo.lots.length, 2);
    assert.equal(json(again).cargo.lots[1].units_milli, 15_000);
    assert.equal(json(again).credits, 868 - 66);
  });

  test('talents, quirks and crew perks never change the price, and raise the sale of bought ore once', async () => {
    const pilot = await newPilot('ShrewdBuyer');
    await setCredits(pilot, 1000);
    await makeShrewd(pilot);
    const { cargo } = json(await buy(pilot, destitute(pilot), 20_000));
    assert.equal(await credits(pilot), 736);

    // The engine signs the sale at what a thriving station pays: the price asked, before the quirk.
    const fields = {
      pilotId: pilot.id,
      stationId: randomUUID(),
      items: [{
        resourceType: 'IRON', unitsMilli: 20_000, grade: 1, purityBp: 6000,
        originSystemH3: SYSTEM, originFactionId: 'independent', customsStatus: 'DOMESTIC_OR_FREE'
      }],
      totalCredits: 264,
      soldAtMs: Date.now(),
      nonce: randomBytes(16).toString('base64'),
      leaseId: cargo.lease_id,
      sessionId: randomUUID(),
      seq: 1,
      remaining: []
    };
    const saleRecord = { ...fields, signature: sign(null, canonicalSaleRecordPayload(fields), rtseKey).toString('base64') };
    for (const replayed of [false, true]) {
      const sold = await call(pilot, 'POST', '/game/cargo/sell', { saleRecord });
      assert.equal(sold.statusCode, 200, sold.body);
      assert.equal(json(sold).oreSaleBonusCredits, 16); // 6 % of 264
      assert.equal(json(sold).grossCredits, 280);
      assert.equal(json(sold).replayed, replayed);
      assert.equal(await credits(pilot), 1016);
    }

    await addCrew(pilot, { crewClass: 'QUARTERMASTER', rank: 'MASTER' });
    const res = await buy(pilot, destitute(pilot), 20_000);
    assert.equal(json(res).purchase.cost_credits, 264, res.body);
    assert.equal(await credits(pilot), 752);
  });

  test('refuses what the engine did not offer, more than it offers or than the pilot can pay, changing nothing', async () => {
    const pilot = await newPilot('OreRefused');
    await setCredits(pilot, 100);
    const code = async (promise, status, expected) => {
      const res = await promise;
      assert.equal(res.statusCode, status, res.body);
      assert.equal(json(res).code, expected);
    };
    await code(buy(pilot, undefined, 1000), 403, 'docked_receipt_required');
    await code(buy(pilot, dockedReceipt(pilot), 1000), 409, 'ore_offer_not_found');
    await code(buy(pilot, destitute(pilot), 1000, 2), 409, 'ore_offer_not_found');
    // A price the client states rather than the engine signed does not verify, nor does an offer added to a receipt.
    const receipt = destitute(pilot);
    await code(buy(pilot, { ...receipt, oreOffers: [{ ...IRON, priceMillicreditsPerM3: 1 }, SILICON] }, 1000), 403, 'docked_receipt_invalid');
    await code(buy(pilot, { ...dockedReceipt(pilot), oreOffers: [IRON] }, 1000), 403, 'docked_receipt_invalid');
    await code(buy(pilot, destitute(pilot), 20_001), 409, 'ore_offer_exceeded');
    await code(buy(pilot, destitute(pilot), 10_000), 402, 'ore_unaffordable');
    assert.equal(await credits(pilot), 100);
    assert.deepEqual(await hold(pilot), []);
  });

  test('keeps to the hold\'s capacity and its 32 lots', async () => {
    const pilot = await newPilot('OreFull');
    await setCredits(pilot, 1000);
    // A Tier 1 hold takes 20 m3.
    await stockHold(pilot, [{ resourceType: 'FERRITE', unitsMilli: 19_000, grade: 1, purityBp: 8000 }]);
    const full = await buy(pilot, destitute(pilot), 1001);
    assert.equal(json(full).code, 'cargo_hold_full', full.body);
    assert.equal(await credits(pilot), 1000);

    const lots = Array.from({ length: 32 }, (_, i) => ({ resourceType: 'FERRITE', unitsMilli: 1, grade: 1, purityBp: 5000 + i }));
    await stockHold(pilot, lots);
    const crowded = await buy(pilot, destitute(pilot), 1000);
    assert.equal(json(crowded).code, 'cargo_hold_full', crowded.body);
    assert.equal(await credits(pilot), 1000);
    assert.equal((await hold(pilot)).length, 32);
  });
});
