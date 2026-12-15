import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, randomBytes, randomUUID, sign } from 'node:crypto';
import {
  PASSWORD, app, attestationHeaders, berthHailReceipt, call, closeApp, credits, dockedReceipt, json, newPilot, receiptAtOrigin,
  rtseKey, setCredits, signedOffer
} from './helpers.js';
import env from '../src/config/env.js';
import { CREDIT_REASONS, changeCredits } from '../src/lib/credits.js';
import { planFinePayments } from '../src/lib/customs-fines.js';
import { canonicalCustomsSeizurePayload } from '../src/lib/customs-seizure.js';
import { canonicalClaimPayload } from '../src/lib/mission-claim.js';
import { missionOfferVersion } from '../src/lib/mission-offer.js';

const MINUTE_MS = 60_000;

before(async () => { await app.ready(); });
after(closeApp);

// A held covert mission (it pays 2500) and the engine's capture of the ship carrying it.
const covert = (pilot, overrides = {}) => signedOffer(pilot, {
  visibility: 'MISSION_VISIBILITY_COVERT', archetype: 'MISSION_ARCHETYPE_SABOTEUR_INSERTION',
  faction_id: 'alpha', reputation_change: 25, opposed_faction_id: 'beta', opposed_reputation_change: -15,
  clandestine_bonus_credits: 625, carries_contraband_or_operative: true, ...overrides
});
async function take(pilot, offer = covert(pilot)) {
  const response = await call(pilot, 'POST', '/game/missions/accept', { offer, dockedReceipt: receiptAtOrigin(pilot, offer) });
  assert.equal(response.statusCode, 200, response.body);
  return json(response).active;
}
const seizureFor = (pilot, active, overrides = {}) => {
  const claim = {
    pilotId: pilot.id,
    stationEntityId: randomUUID(),
    systemH3: '8828308281fffff',
    controllingFactionId: 'beta',
    missionId: active?.mission_id ?? '',
    inspectionOutcome: 4,
    captureTier: 3,
    exposureScoreMilli: 74500,
    seizedAtMs: Date.now() - 1000,
    nonce: randomBytes(16).toString('base64'),
    ...overrides
  };
  claim.signature = sign(null, canonicalCustomsSeizurePayload(claim), rtseKey).toString('base64');
  return claim;
};
async function seize(pilot, claim) {
  const response = await call(pilot, 'POST', '/game/missions/seizure', { claim });
  assert.equal(response.statusCode, 200, response.body);
  return json(response);
}
const completionFor = (pilot, active, overrides = {}) => {
  const claim = {
    missionId: active.mission_id, playerShipId: pilot.id, destinationStationId: active.offer.destination_station_id,
    acceptedAtMs: active.accepted_at_ms, completedAtMs: active.accepted_at_ms + 1000, durationTakenMs: 1000,
    rewardCredits: active.offer.reward_credits, reputationChange: active.offer.reputation_change,
    wasDetected: false, exposureScoreMilli: 22000, opposedReputationChange: 0, bribePaidCredits: 0, ...overrides
  };
  claim.signature = sign(null, canonicalClaimPayload(claim, false, missionOfferVersion(active.offer)), rtseKey).toString('base64');
  return claim;
};

// An assessed fine and a station lockout written directly, as a tier 3 capture leaves them.
const fine = (pilot, overrides = {}) => app.prisma.customsFine.create({
  data: {
    playerId: pilot.id, nonce: randomBytes(16).toString('hex'), stationId: randomUUID(), factionId: 'beta', captureTier: 3,
    fineCredits: overrides.owedCredits ?? 750, owedCredits: 750, seizedAtMs: BigInt(Date.now() - 1000), ...overrides
  }
});
const lockOut = (pilot, stationId, overrides = {}) => app.prisma.stationLockout.create({
  data: { playerId: pilot.id, stationId, tier: 3, until: new Date(Date.now() + 30 * MINUTE_MS), ...overrides }
});
const lockoutOf = (pilot, stationId) =>
  app.prisma.stationLockout.findUnique({ where: { playerId_stationId: { playerId: pilot.id, stationId } } });
const fineRow = (row) => app.prisma.customsFine.findUnique({ where: { id: row.id } });
const revisionOf = async (pilot) => (await app.prisma.player.findUnique({ where: { id: pilot.id } })).authorityRevision;
const creditRows = async (pilot, reason) =>
  (await app.prisma.creditLedger.findMany({ where: { playerId: pilot.id, reason }, orderBy: { id: 'asc' } }))
    .map((row) => [row.amount, row.balanceAfter, row.referenceId]);
const owed = async (pilot) => json(await call(pilot, 'GET', '/game/customs/fines'));
const lockedStations = async (pilot) =>
  json(await call(pilot, 'GET', '/game/missions/lockouts')).lockouts.map((lockout) => lockout.station_id).sort();

// The engine's SETTLE_CUSTOMS hail receipt (hail_intent 6) at a beta station unless `overrides` say otherwise.
const settleHail = (pilot, overrides = {}, signer = rtseKey) =>
  berthHailReceipt(pilot, { hailIntent: 6, controllingFactionId: 'beta', ...overrides }, signer);
const settle = (pilot, body) => call(pilot, 'POST', '/game/customs/settle', body);
async function settled(pilot, body) {
  const response = await settle(pilot, body);
  assert.equal(response.statusCode, 200, response.body);
  return json(response);
}
// A payout of `amount` credits, as every route makes one.
const pay = (pilot, amount) =>
  app.prisma.$transaction((tx) => changeCredits(tx, pilot.id, amount, { reason: CREDIT_REASONS.DEV_GRANT, referenceId: 'test' }));

describe('assessed customs fines', () => {
  describe('assessment', () => {
    const configured = env.CUSTOMS_FINE_ASSESSMENT_ENABLED;
    after(() => { env.CUSTOMS_FINE_ASSESSMENT_ENABLED = configured; });

    test('is off by default, and off takes the fine of an armed boarding at once', async () => {
      assert.equal(configured, false);
      env.CUSTOMS_FINE_ASSESSMENT_ENABLED = false;
      const pilot = await newPilot();
      const active = await take(pilot);
      await setCredits(pilot, 1000);
      const body = await seize(pilot, seizureFor(pilot, active));
      assert.equal(body.fine_credits, 750);
      assert.equal(body.fine_assessed_credits, undefined);
      assert.equal(await credits(pilot), 250);
      assert.equal(await app.prisma.customsFine.count({ where: { playerId: pilot.id } }), 0);
      assert.deepEqual((await owed(pilot)).fines, []);
    });

    test('on, a tier 3 capture takes nothing and records the fine against the station and its faction', async () => {
      env.CUSTOMS_FINE_ASSESSMENT_ENABLED = true;
      const pilot = await newPilot();
      const active = await take(pilot);
      await setCredits(pilot, 1000);
      const claim = seizureFor(pilot, active);
      const body = await seize(pilot, claim);
      assert.equal(body.fine_credits, 0);
      assert.equal(body.fine_assessed_credits, 750); // 30% of the offered 2500
      assert.equal(body.fine_unpaid_credits, undefined);
      assert.equal(await credits(pilot), 1000);
      assert.deepEqual(await creditRows(pilot, 'CUSTOMS_FINE'), []);

      const listed = await owed(pilot);
      assert.equal(listed.success, true);
      assert.equal(listed.owed_credits, 750);
      assert.equal(listed.fines.length, 1);
      const [entry] = listed.fines;
      assert.deepEqual(
        [entry.station_id, entry.faction_id, entry.owed_credits, entry.lockout_until_ms],
        [claim.stationEntityId, 'beta', 750, claim.seizedAtMs + 30 * MINUTE_MS]
      );
      // The capture's other effects are unchanged: the station is locked out.
      assert.deepEqual(await lockedStations(pilot), [claim.stationEntityId]);

      // A replay assesses nothing more.
      const replay = await seize(pilot, claim);
      assert.equal(replay.replayed, true);
      assert.equal(await app.prisma.customsFine.count({ where: { playerId: pilot.id } }), 1);
      assert.equal(await credits(pilot), 1000);
    });

    test('on, a tier 4 fine is assessed too, even from a pilot with nothing', async () => {
      env.CUSTOMS_FINE_ASSESSMENT_ENABLED = true;
      const pilot = await newPilot();
      const active = await take(pilot);
      const body = await seize(pilot, seizureFor(pilot, active, { captureTier: 4, controllingFactionId: '' }));
      assert.equal(body.fine_credits, 0);
      assert.equal(body.fine_assessed_credits, 875); // 35% of 2500
      const [entry] = (await owed(pilot)).fines;
      assert.deepEqual([entry.faction_id, entry.owed_credits], ['', 875]);
    });

    test('on, a tier 1 or 2 fine is still taken at once and nothing is owed', async () => {
      env.CUSTOMS_FINE_ASSESSMENT_ENABLED = true;
      for (const [overrides, fineCredits] of [[{ captureTier: 2 }, 625], [{ captureTier: 1, inspectionOutcome: 3 }, 375]]) {
        const pilot = await newPilot();
        const active = await take(pilot);
        await setCredits(pilot, 1000);
        const body = await seize(pilot, seizureFor(pilot, active, overrides));
        assert.equal(body.fine_credits, fineCredits);
        assert.equal(body.fine_assessed_credits, undefined);
        assert.equal(await credits(pilot), 1000 - fineCredits);
        assert.equal(await app.prisma.customsFine.count({ where: { playerId: pilot.id } }), 0);
      }
    });

    test('on, a capture that fines nothing assesses nothing', async () => {
      env.CUSTOMS_FINE_ASSESSMENT_ENABLED = true;
      const pilot = await newPilot();
      const body = await seize(pilot, seizureFor(pilot, null));
      assert.equal(body.fine_credits, 0);
      assert.equal(body.fine_assessed_credits, undefined);
      assert.equal(await app.prisma.customsFine.count({ where: { playerId: pilot.id } }), 0);
    });

    test('on, the pilot pays by hail and the station lockout ends at once', async () => {
      env.CUSTOMS_FINE_ASSESSMENT_ENABLED = true;
      const pilot = await newPilot();
      const active = await take(pilot);
      await setCredits(pilot, 1000);
      const claim = seizureFor(pilot, active);
      const seizure = await seize(pilot, claim);
      assert.ok(app.jwt.verify(seizure.token).factions.active_lockouts.includes(claim.stationEntityId));
      const body = await settled(pilot, { hailReceipt: settleHail(pilot, { stationEntityId: claim.stationEntityId }) });
      assert.equal(body.paid_credits, 750);
      assert.equal(body.credits, 250);
      assert.deepEqual(body.station_ids, [claim.stationEntityId]);
      assert.deepEqual(await lockedStations(pilot), []);
      assert.deepEqual(app.jwt.verify(body.token).factions.active_lockouts, []);
      assert.deepEqual((await owed(pilot)).fines, []);
    });
  });

  describe('settling', () => {
    test('a hail at the station pays the fine in full, ends its lockout, raises the revision and reissues the token', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 1000);
      const owedFine = await fine(pilot);
      await lockOut(pilot, owedFine.stationId);
      const revision = await revisionOf(pilot);
      const receipt = settleHail(pilot, { stationEntityId: owedFine.stationId });
      const body = await settled(pilot, { hailReceipt: receipt });
      assert.deepEqual(
        [body.success, body.paid_credits, body.credits, body.station_ids],
        [true, 750, 250, [owedFine.stationId]]
      );
      const paid = await fineRow(owedFine);
      assert.equal(paid.owedCredits, 0);
      assert.ok(paid.paidAt);
      assert.equal(await lockoutOf(pilot, owedFine.stationId), null);
      assert.equal(await revisionOf(pilot), revision + 1n);
      const claims = app.jwt.verify(body.token);
      assert.equal(claims.authority_revision, Number(revision) + 1);
      assert.deepEqual(claims.factions.active_lockouts, []);
      assert.equal(claims.wallet_credits, 250);
      assert.deepEqual(
        await creditRows(pilot, 'CUSTOMS_FINE_SETTLED'),
        [[-750, 250, Buffer.from(receipt.nonce, 'base64').toString('hex')]]
      );

      // With nothing left to pay the same receipt succeeds and changes nothing.
      const again = await settled(pilot, { hailReceipt: receipt });
      assert.deepEqual([again.paid_credits, again.credits, again.station_ids], [0, 250, []]);
      assert.ok(again.token);
      assert.equal(await revisionOf(pilot), revision + 1n);
      assert.equal((await creditRows(pilot, 'CUSTOMS_FINE_SETTLED')).length, 1);
    });

    test('a pilot who owes nothing is answered with success and nothing changes', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 100);
      const revision = await revisionOf(pilot);
      const body = await settled(pilot, { hailReceipt: settleHail(pilot) });
      assert.deepEqual([body.success, body.paid_credits, body.credits, body.station_ids], [true, 0, 100, []]);
      assert.equal(await revisionOf(pilot), revision);
    });

    test('all or nothing: a balance short of the whole sum is refused and takes nothing', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 400);
      const [first, second] = [await fine(pilot, { owedCredits: 300 }), await fine(pilot, { owedCredits: 200 })];
      await lockOut(pilot, first.stationId);
      const revision = await revisionOf(pilot);
      const response = await settle(pilot, { hailReceipt: settleHail(pilot, { stationEntityId: first.stationId }) });
      assert.equal(response.statusCode, 402, response.body);
      const body = json(response);
      assert.deepEqual([body.code, body.owed_credits, body.credits], ['customs_fine_unaffordable', 500, 400]);
      assert.equal(await credits(pilot), 400);
      assert.deepEqual([(await fineRow(first)).owedCredits, (await fineRow(second)).owedCredits], [300, 200]);
      assert.ok(await lockoutOf(pilot, first.stationId));
      assert.equal(await revisionOf(pilot), revision);
    });

    test('a faction station settles the fines of every station of its faction; an independent fine is paid only at its station', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 1000);
      const a = await fine(pilot, { owedCredits: 300 });
      const b = await fine(pilot, { owedCredits: 200 });
      const independent = await fine(pilot, { owedCredits: 100, factionId: '' });
      const alpha = await fine(pilot, { owedCredits: 50, factionId: 'alpha' });
      for (const row of [a, b, independent]) await lockOut(pilot, row.stationId);

      // A third beta station, where nothing was assessed.
      const body = await settled(pilot, { hailReceipt: settleHail(pilot) });
      assert.equal(body.paid_credits, 500);
      assert.deepEqual(body.station_ids, [a.stationId, b.stationId].sort());
      assert.deepEqual(await lockedStations(pilot), [independent.stationId]);
      assert.deepEqual((await owed(pilot)).fines.map((entry) => entry.station_id).sort(), [independent.stationId, alpha.stationId].sort());

      // Another independent station pays nothing; the fine's own station does.
      assert.equal((await settled(pilot, { hailReceipt: settleHail(pilot, { controllingFactionId: '' }) })).paid_credits, 0);
      const there = await settled(pilot, { hailReceipt: settleHail(pilot, { controllingFactionId: '', stationEntityId: independent.stationId }) });
      assert.deepEqual([there.paid_credits, there.station_ids], [100, [independent.stationId]]);
      assert.deepEqual(await lockedStations(pilot), []);
      const last = await settled(pilot, { hailReceipt: settleHail(pilot, { controllingFactionId: 'alpha' }) });
      assert.deepEqual([last.paid_credits, last.credits, last.station_ids], [50, 350, [alpha.stationId]]);
    });

    test('a docked receipt settles too, at a station that locks the pilot out or elsewhere in its faction', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 2000);
      const first = await fine(pilot);
      await lockOut(pilot, first.stationId);
      const body = await settled(pilot, { dockedReceipt: dockedReceipt(pilot, { dockedEntityId: first.stationId, controllingFactionId: 'beta' }) });
      assert.deepEqual([body.paid_credits, body.credits, body.station_ids], [750, 1250, [first.stationId]]);
      assert.equal(await lockoutOf(pilot, first.stationId), null);

      const second = await fine(pilot, { owedCredits: 100 });
      await lockOut(pilot, second.stationId);
      const elsewhere = await settled(pilot, { dockedReceipt: dockedReceipt(pilot, { controllingFactionId: 'beta' }) });
      assert.deepEqual([elsewhere.paid_credits, elsewhere.station_ids], [100, [second.stationId]]);
    });

    test('standing, colors and lockouts never refuse it', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 1000);
      const owedFine = await fine(pilot);
      await lockOut(pilot, owedFine.stationId);
      await app.prisma.playerReputation.upsert({
        where: { playerId_factionId: { playerId: pilot.id, factionId: 'beta' } },
        update: { standing: -1000 }, create: { playerId: pilot.id, factionId: 'beta', standing: -1000 }
      });
      const body = await settled(pilot, { hailReceipt: settleHail(pilot, { stationEntityId: owedFine.stationId }) });
      assert.equal(body.paid_credits, 750);
    });

    test('only the customs part of a lockout ends: a combat crime\'s runs on', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 5000);
      const nowMs = Date.now();
      // The crime's part ends before the capture's, is the whole lockout, or is already over.
      const shorter = await fine(pilot, { owedCredits: 100 });
      const crimeUntil = new Date(nowMs + 10 * MINUTE_MS);
      await lockOut(pilot, shorter.stationId, { crimeUntil });
      const whole = await fine(pilot, { owedCredits: 100 });
      const until = new Date(nowMs + 30 * MINUTE_MS);
      await lockOut(pilot, whole.stationId, { until, crimeUntil: until, tier: 0 });
      const over = await fine(pilot, { owedCredits: 100 });
      await lockOut(pilot, over.stationId, { crimeUntil: new Date(nowMs - MINUTE_MS) });

      const body = await settled(pilot, { hailReceipt: settleHail(pilot) });
      assert.equal(body.paid_credits, 300);
      const kept = await lockoutOf(pilot, shorter.stationId);
      assert.deepEqual([kept.until.getTime(), kept.tier], [crimeUntil.getTime(), 0]);
      assert.equal((await lockoutOf(pilot, whole.stationId)).until.getTime(), until.getTime());
      assert.equal(await lockoutOf(pilot, over.stationId), null);
      assert.deepEqual([...app.jwt.verify(body.token).factions.active_lockouts].sort(), [shorter.stationId, whole.stationId].sort());
    });

    test('a receipt that does not prove the place is refused and pays nothing', async () => {
      const [pilot, other] = [await newPilot(), await newPilot()];
      await setCredits(pilot, 1000);
      const owedFine = await fine(pilot);
      const at = { stationEntityId: owedFine.stationId };
      const stranger = createPrivateKey({
        key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 9)]), format: 'der', type: 'pkcs8'
      });
      const refusedAs = async (body, status, code) => {
        const response = await settle(pilot, body);
        assert.equal(response.statusCode, status, response.body);
        if (code) assert.equal(json(response).code, code, response.body);
      };
      // Every other intent, the mining permit's (2) and the berth's (5) included.
      for (const hailIntent of [0, 1, 2, 3, 4, 5, 7]) {
        await refusedAs({ hailReceipt: settleHail(pilot, { ...at, hailIntent }) }, 403, 'hail_receipt_wrong_intent');
      }
      await refusedAs({ hailReceipt: settleHail(pilot, { ...at, issuedAtMs: Date.now() - 2 * MINUTE_MS }) }, 403, 'hail_receipt_expired');
      await refusedAs({ hailReceipt: settleHail(other, at) }, 403, 'hail_receipt_invalid');
      await refusedAs({ hailReceipt: settleHail(pilot, at, stranger) }, 403, 'hail_receipt_invalid');
      await refusedAs({ hailReceipt: { ...settleHail(pilot), ...at } }, 403, 'hail_receipt_invalid');
      await refusedAs({ dockedReceipt: dockedReceipt(other, { dockedEntityId: owedFine.stationId, controllingFactionId: 'beta' }) }, 403, 'docked_receipt_invalid');
      // Exactly one proof.
      await refusedAs({}, 400);
      await refusedAs({
        hailReceipt: settleHail(pilot, at), dockedReceipt: dockedReceipt(pilot, { dockedEntityId: owedFine.stationId, controllingFactionId: 'beta' })
      }, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/game/customs/settle', payload: { hailReceipt: settleHail(pilot, at) } })).statusCode, 401);
      assert.equal(await credits(pilot), 1000);
      assert.equal((await fineRow(owedFine)).owedCredits, 750);
    });

    test('the settle hail buys nothing else: the mining permit and the berth refuse intent 6', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 5000);
      const permit = await call(pilot, 'POST', '/game/factions/mining-permit', { hailReceipt: settleHail(pilot) });
      assert.equal(permit.statusCode, 403, permit.body);
      assert.ok([json(permit).error, json(permit).code].includes('hail_receipt_wrong_intent'), permit.body);
      const berth = await call(pilot, 'POST', '/game/dock/berth', { hailReceipt: settleHail(pilot, { controllingFactionId: '' }) });
      assert.equal(berth.statusCode, 403, berth.body);
      assert.equal(json(berth).code, 'hail_receipt_wrong_intent');
      assert.equal(await credits(pilot), 5000);
    });
  });

  describe('garnish', () => {
    test('credits pay fines in turn until they run out', () => {
      const fines = [{ id: 'a', owedCredits: 500 }, { id: 'b', owedCredits: 400 }, { id: 'c', owedCredits: 10 }];
      const plan = (amount) => planFinePayments(fines, amount).map(({ fine: row, paid }) => [row.id, paid]);
      assert.deepEqual(plan(0), []);
      assert.deepEqual(plan(300), [['a', 300]]);
      assert.deepEqual(plan(700), [['a', 500], ['b', 200]]);
      assert.deepEqual(plan(5000), [['a', 500], ['b', 400], ['c', 10]]);
    });

    test('a payout smaller than what is owed goes to the fine whole; the lockout stands', async () => {
      const pilot = await newPilot();
      const owedFine = await fine(pilot);
      await lockOut(pilot, owedFine.stationId);
      const revision = await revisionOf(pilot);
      assert.equal(await pay(pilot, 300), 0);
      assert.equal(await credits(pilot), 0);
      assert.equal((await fineRow(owedFine)).owedCredits, 450);
      assert.equal((await fineRow(owedFine)).paidAt, null);
      assert.ok(await lockoutOf(pilot, owedFine.stationId));
      assert.equal(await revisionOf(pilot), revision);
      // The payout is recorded whole, then what the fine took of it.
      assert.deepEqual(await creditRows(pilot, 'DEV_GRANT'), [[300, 300, 'test']]);
      assert.deepEqual(await creditRows(pilot, 'CUSTOMS_FINE_GARNISH'), [[-300, 0, owedFine.nonce]]);
      assert.equal((await owed(pilot)).owed_credits, 450);
    });

    test('a payout that pays the fine off gives the pilot the rest, ends the lockout and raises the revision', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 40);
      const owedFine = await fine(pilot, { owedCredits: 200 });
      await lockOut(pilot, owedFine.stationId);
      const revision = await revisionOf(pilot);
      assert.equal(await pay(pilot, 500), 340);
      assert.equal(await credits(pilot), 340);
      const paid = await fineRow(owedFine);
      assert.equal(paid.owedCredits, 0);
      assert.ok(paid.paidAt);
      assert.equal(await lockoutOf(pilot, owedFine.stationId), null);
      assert.equal(await revisionOf(pilot), revision + 1n);
      assert.deepEqual((await owed(pilot)).fines, []);
      // Nothing is owed any more, so the next payout is the pilot's whole.
      assert.equal(await pay(pilot, 100), 440);
      assert.equal((await creditRows(pilot, 'CUSTOMS_FINE_GARNISH')).length, 1);
    });

    test('the oldest fine is paid first, and a lockout ends only once its station has no unpaid fine', async () => {
      const pilot = await newPilot();
      const nowMs = Date.now();
      const stationId = randomUUID();
      const newer = await fine(pilot, { owedCredits: 400, seizedAtMs: BigInt(nowMs - 1000) });
      const oldest = await fine(pilot, { owedCredits: 500, seizedAtMs: BigInt(nowMs - 60_000), stationId });
      const sameStation = await fine(pilot, { owedCredits: 50, seizedAtMs: BigInt(nowMs - 500), stationId });
      await lockOut(pilot, stationId);
      await lockOut(pilot, newer.stationId);
      const revision = await revisionOf(pilot);

      assert.equal(await pay(pilot, 700), 0);
      assert.deepEqual(
        [(await fineRow(oldest)).owedCredits, (await fineRow(newer)).owedCredits, (await fineRow(sameStation)).owedCredits],
        [0, 200, 50]
      );
      assert.ok(await lockoutOf(pilot, stationId), 'the station still has an unpaid fine');
      assert.equal(await revisionOf(pilot), revision);
      assert.deepEqual(await creditRows(pilot, 'CUSTOMS_FINE_GARNISH'), [[-500, 200, oldest.nonce], [-200, 0, newer.nonce]]);

      assert.equal(await pay(pilot, 300), 50);
      assert.equal(await lockoutOf(pilot, stationId), null);
      assert.equal(await lockoutOf(pilot, newer.stationId), null);
      assert.equal(await revisionOf(pilot), revision + 1n);
    });

    test('paying a fine off with no lockout left to end leaves the revision alone', async () => {
      const pilot = await newPilot();
      const owedFine = await fine(pilot, { owedCredits: 100 });
      await lockOut(pilot, owedFine.stationId, { until: new Date(Date.now() - MINUTE_MS) });
      const revision = await revisionOf(pilot);
      assert.equal(await pay(pilot, 100), 0);
      assert.equal((await fineRow(owedFine)).owedCredits, 0);
      assert.equal(await revisionOf(pilot), revision);
    });

    test('a debit is not a payout, and owing refuses nothing', async () => {
      const pilot = await newPilot();
      await setCredits(pilot, 500);
      const owedFine = await fine(pilot);
      assert.equal(await pay(pilot, -100), 400);
      assert.equal(await pay(pilot, -500), null, 'the balance never goes below zero');
      assert.equal(await credits(pilot), 400);
      assert.equal((await fineRow(owedFine)).owedCredits, 750);
      assert.deepEqual(await creditRows(pilot, 'CUSTOMS_FINE_GARNISH'), []);
    });

    test('a mission payout pays the fine first and its token no longer lists the ended lockout', async () => {
      const pilot = await newPilot();
      const active = await take(pilot);
      const owedFine = await fine(pilot);
      await lockOut(pilot, owedFine.stationId);
      const revision = await revisionOf(pilot);
      const response = await call(pilot, 'POST', '/game/missions/complete', { claim: completionFor(pilot, active) });
      assert.equal(response.statusCode, 200, response.body);
      const body = json(response);
      assert.ok(body.netCredits > 750);
      assert.equal(body.credits, body.netCredits - 750);
      assert.equal(await credits(pilot), body.netCredits - 750);
      assert.deepEqual(await creditRows(pilot, 'CUSTOMS_FINE_GARNISH'), [[-750, body.netCredits - 750, owedFine.nonce]]);
      assert.equal((await fineRow(owedFine)).owedCredits, 0);
      assert.equal(await lockoutOf(pilot, owedFine.stationId), null);
      assert.ok(await revisionOf(pilot) > revision);
      const claims = app.jwt.verify(body.token);
      assert.deepEqual(claims.factions.active_lockouts, []);
      assert.equal(claims.authority_revision, Number(await revisionOf(pilot)));
      assert.equal(claims.wallet_credits, body.credits);
    });
  });

  describe('the wallet_credits claim', () => {
    const login = async (pilot) => {
      const response = await app.inject({
        method: 'POST', url: '/auth/login', headers: attestationHeaders,
        payload: { email: pilot.email, password: PASSWORD, deviceId: 'login-test-device-id' }
      });
      assert.equal(response.statusCode, 200, response.body);
      return app.jwt.verify(json(response).token);
    };

    test('a login signs the balance as it stands, 0 included', async () => {
      const pilot = await newPilot();
      assert.equal(app.jwt.verify(pilot.token).wallet_credits, 0);
      await setCredits(pilot, 12_345);
      assert.equal((await login(pilot)).wallet_credits, 12_345);
    });

    test('a reissued token signs the balance afresh, never the one the caller\'s token carried', async () => {
      const pilot = await newPilot();
      assert.equal(app.jwt.verify(pilot.token).wallet_credits, 0);
      await setCredits(pilot, 900);
      const body = await seize(pilot, seizureFor(pilot, null, { captureTier: 1, inspectionOutcome: 3 }));
      assert.equal(app.jwt.verify(body.token).wallet_credits, 900);
      const settledBody = await settled(pilot, { hailReceipt: settleHail(pilot) });
      assert.equal(app.jwt.verify(settledBody.token).wallet_credits, 900);
    });
  });
});
