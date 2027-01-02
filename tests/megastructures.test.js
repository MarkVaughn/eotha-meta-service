import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { app, call, closeApp, credits, dockedReceipt, internalRtseHeaders, json, newPilot, setCredits } from './helpers.js';
import { CELL, REGION, SYSTEM, trailClaim } from './casino-helpers.js';
import { clearOfHourBoundary, gatherBody, signedIntelItem, currentHour } from './intel-helpers.js';
import { canonicalTrailClaimPayload, trailClaimFrom, verifyTrailClaim } from '../src/lib/megastructure-claim.js';
import { identityClaims } from '../src/lib/identity-claims.js';
import { ShipStateReport, ShipStateReportAck, ShipStateReportStatus } from '../src/lib/contracts/ship-state.js';

before(async () => { await app.ready(); });
after(closeApp);

const golden = JSON.parse(readFileSync(new URL('./fixtures/contracts/relay/megastructure_trail_claim_golden.json', import.meta.url), 'utf8'));
const goldenKey = createPublicKey({
  key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(golden.public_key_hex, 'hex')]), format: 'der', type: 'spki'
});

const [RUMOUR, EVIDENCE, NO_EVIDENCE, BEARING, LOCATED, ARRIVED] = [1, 2, 3, 4, 5, 6];
const result = (name) => `MEGASTRUCTURE_CLAIM_RESULT_${name}`;

const relay = async (pilot, claim) => {
  const res = await call(pilot, 'POST', '/game/megastructures/claim', { claim });
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
};
const journal = async (pilot) => json(await call(pilot, 'GET', '/game/megastructures'));
const claimsOf = (pilot) => identityClaims(app.prisma, pilot.id, { hull_tier: 1 });

describe('the trail claim vectors', () => {
  test('are the bytes this service verifies, and the invalid bodies are refused', () => {
    for (const { body, signing_bytes_hex: bytes } of golden.vectors) {
      const claim = trailClaimFrom(body);
      assert.equal(canonicalTrailClaimPayload(claim).toString('hex'), bytes);
      assert.ok(verifyTrailClaim(claim, { pilotId: body.pilotId, publicKey: goldenKey }));
    }
    for (const { name, body } of golden.invalid) {
      assert.equal(verifyTrailClaim(trailClaimFrom(body), { pilotId: 'pilot-1', publicKey: goldenKey }), false, name);
    }
  });
});

describe('a trail', () => {
  test('goes from rumour to arrival, and pays once', async () => {
    const pilot = await newPilot('Trail');
    const at = Date.now() - 60_000;
    const rumour = trailClaim(pilot, RUMOUR, { issuedAtMs: at });
    const first = await relay(pilot, rumour);
    assert.deepEqual([first.result, first.trail.step, first.credits_awarded], [result('RECORDED'), 'MEGASTRUCTURE_TRAIL_STEP_RUMOUR', 0]);
    assert.equal((await relay(pilot, rumour)).result, result('ALREADY_RECORDED'));

    const deed = `passage-${randomUUID()}`;
    await relay(pilot, trailClaim(pilot, NO_EVIDENCE, { sourceRef: deed, issuedAtMs: at + 1 }));
    assert.equal((await relay(pilot, trailClaim(pilot, NO_EVIDENCE, { sourceRef: deed, issuedAtMs: at + 2 }))).trail.tries, 1);
    const evidence = await relay(pilot, trailClaim(pilot, EVIDENCE, { issuedAtMs: at + 3 }));
    assert.deepEqual([evidence.trail.step, evidence.trail.cell_h3], ['MEGASTRUCTURE_TRAIL_STEP_EVIDENCE', CELL]);
    await relay(pilot, trailClaim(pilot, BEARING, { issuedAtMs: at + 4 }));
    const located = await relay(pilot, trailClaim(pilot, LOCATED, { bearingSystemH3: '8828308283fffff', issuedAtMs: at + 5 }));
    assert.deepEqual(
      [located.trail.step, located.trail.system_h3, located.trail.bearings.map((line) => line.system_h3)],
      ['MEGASTRUCTURE_TRAIL_STEP_LOCATED', SYSTEM, ['8828308281fffff', '8828308283fffff']]
    );
    assert.deepEqual((await claimsOf(pilot)).megastructure_trails, [{ region_h3: REGION, step: 3, tries: 1, bearing_system_h3: '8828308281fffff' }]);

    const arrival = trailClaim(pilot, ARRIVED, { issuedAtMs: at + 6 });
    const arrived = await relay(pilot, arrival);
    assert.deepEqual([arrived.trail.step, arrived.credits_awarded], ['MEGASTRUCTURE_TRAIL_STEP_FOUND', 1000]);
    assert.ok(arrived.captain_xp_awarded >= 200);
    assert.equal(JSON.parse(Buffer.from(arrived.token.split('.')[1], 'base64url')).wallet_credits, 1000);
    const again = await relay(pilot, arrival);
    assert.deepEqual([again.result, again.credits_awarded], [result('ALREADY_RECORDED'), 1000]);
    assert.equal(await credits(pilot), 1000);
    const claims = await claimsOf(pilot);
    assert.deepEqual([claims.megastructure_trails, claims.megastructures_found], [undefined, [REGION]]);
    const book = await journal(pilot);
    assert.deepEqual([book.arrival_reward_credits, book.trails.length, book.trails[0].evidence_chance_pct], [1000, 1, 25]);
  });

  test('keeps the line of each clue that carried one, oldest first', async () => {
    const pilot = await newPilot('Trail');
    const at = Date.now() - 60_000;
    await relay(pilot, trailClaim(pilot, EVIDENCE, { issuedAtMs: at + 2, text: 'A transit tag.' }));
    await relay(pilot, trailClaim(pilot, NO_EVIDENCE, { issuedAtMs: at + 1 }));
    const rumour = trailClaim(pilot, RUMOUR, { issuedAtMs: at, text: 'A dark system.' });
    await relay(pilot, rumour);
    await relay(pilot, rumour);
    assert.deepEqual((await journal(pilot)).trails[0].clues, [
      { event: 'MEGASTRUCTURE_TRAIL_EVENT_RUMOUR', text: 'A dark system.', issued_at_ms: at },
      { event: 'MEGASTRUCTURE_TRAIL_EVENT_EVIDENCE', text: 'A transit tag.', issued_at_ms: at + 2 }
    ]);
    const changed = { ...trailClaim(pilot, BEARING, { text: 'Signed.' }), text: 'Changed.' };
    assert.equal((await relay(pilot, changed)).result, result('REJECTED'));
  });

  test('pays when a clue from before the arrival is delivered after it, and not for one from after', async () => {
    const late = await newPilot('Trail');
    const at = Date.now() - 60_000;
    assert.equal((await relay(late, trailClaim(late, ARRIVED, { issuedAtMs: at }))).credits_awarded, 0);
    assert.equal((await relay(late, trailClaim(late, RUMOUR, { issuedAtMs: at + 1 }))).trail, undefined);
    assert.equal(await credits(late), 0);
    assert.deepEqual((await journal(late)).trails, []);
    assert.deepEqual((await claimsOf(late)).megastructures_found, [REGION]);

    const early = await newPilot('Trail');
    await relay(early, trailClaim(early, ARRIVED, { issuedAtMs: at }));
    await relay(early, trailClaim(early, RUMOUR, { issuedAtMs: at - 1 }));
    assert.equal(await credits(early), 1000);
    assert.equal((await journal(early)).trails[0].step, 'MEGASTRUCTURE_TRAIL_STEP_FOUND');
  });

  test('takes no claim of another pilot, with a bad signature or of a mission never held', async () => {
    const pilot = await newPilot('Trail');
    const other = await newPilot('Trail');
    const missionId = randomUUID();
    const fromMission = trailClaim(pilot, RUMOUR, { sourceRef: `mission-${missionId}` });
    for (const claim of [trailClaim(other, RUMOUR), { ...trailClaim(pilot, RUMOUR), kind: 3 }, fromMission]) {
      assert.equal((await relay(pilot, claim)).result, result('REJECTED'));
    }
    assert.deepEqual((await journal(pilot)).trails, []);
    await app.prisma.playerMission.create({ data: { playerId: pilot.id, missionId, originStationId: randomUUID(), offer: { type: 'MISSION_TYPE_PASSAGE' } } });
    assert.equal((await relay(pilot, fromMission)).result, result('RECORDED'));
  });

  test('is recorded from the engine\'s ship state report', async () => {
    const pilot = await newPilot('Trail');
    const claim = trailClaim(pilot, RUMOUR);
    const message = ShipStateReport.create({
      pilotId: pilot.id,
      state: { position: { latitude: 37.7749, longitude: -122.4194, speedMps: 0, headingDeg: 90 }, stateOrder: '1000' },
      megastructureClaims: [{ ...claim, issuedAtMs: String(claim.issuedAtMs), signature: Buffer.from(claim.signature, 'base64') }]
    });
    const res = await app.inject({
      method: 'POST', url: '/internal/v1/rtse/ship-state',
      headers: { ...internalRtseHeaders, 'content-type': 'application/x-protobuf' },
      payload: Buffer.from(ShipStateReport.encode(message).finish())
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(ShipStateReportAck.decode(res.rawPayload).status, ShipStateReportStatus.SHIP_STATE_REPORT_STATUS_APPLIED);
    assert.equal((await relay(pilot, claim)).result, result('ALREADY_RECORDED'));
  });
});

describe('a mess bar\'s rumour', () => {
  beforeEach(clearOfHourBoundary);

  const rumourItem = (receipt, overrides = {}) => signedIntelItem({
    category: 11,
    slotIndex: 12,
    baseCostCredits: 200,
    stationEntityId: receipt.dockedEntityId,
    systemH3: receipt.systemH3,
    intelId: `intel-${receipt.dockedEntityId}-${currentHour()}-12`,
    detail: undefined,
    ...overrides
  });
  const gather = (pilot, receipt, item, cost) => call(pilot, 'POST', '/game/intel/gather', gatherBody(receipt, 0, cost, { item }));

  test('is sold for 200 credits and no budget', async () => {
    const pilot = await newPilot('Trail');
    await setCredits(pilot, 200);
    const receipt = dockedReceipt(pilot);
    const res = await gather(pilot, receipt, rumourItem(receipt), 200);
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.deepEqual([body.credits_charged, body.budget_remaining, body.item.budget_cost], [200, body.budget_total, 0]);
    assert.equal(await credits(pilot), 0);
  });

  test('is refused at any other slot or price', async () => {
    const pilot = await newPilot('Trail');
    await setCredits(pilot, 1000);
    const receipt = dockedReceipt(pilot);
    for (const overrides of [{ slotIndex: 11 }, { slotIndex: 13 }, { baseCostCredits: 250 }, { isFreeAmbient: true, baseCostCredits: 0 }]) {
      const res = await gather(pilot, receipt, rumourItem(receipt, overrides), overrides.baseCostCredits ?? 200);
      assert.equal(res.statusCode, 403, res.body);
    }
    assert.equal(await credits(pilot), 1000);
  });
});
