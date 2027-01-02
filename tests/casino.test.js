import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  addCrew, app, call, closeApp, credits, dockedReceipt, internalRtseHeaders, json, newPilot, setCredits, voucherPublicKey
} from './helpers.js';
import { buyCasinoBerth, casinoHail, casinoReceipt, raceClaim } from './casino-helpers.js';
import { canonicalRaceClaimPayload, canonicalTicketPayload, raceClaimFrom, verifyRaceClaim } from '../src/lib/casino-record.js';
import { canonicalHailReceiptPayload, verifyHailReceipt } from '../src/lib/hail-receipt.js';
import { identityClaims } from '../src/lib/identity-claims.js';
import { computeShipAttributes } from '../src/config/components.js';
import { ShipStateReport, ShipStateReportAck, ShipStateReportStatus } from '../src/lib/contracts/ship-state.js';

before(async () => { await app.ready(); });
after(closeApp);

// eotha-contracts testdata/relay/, vendored byte for byte.
const golden = (name) => JSON.parse(readFileSync(new URL(`./fixtures/contracts/relay/${name}_golden.json`, import.meta.url), 'utf8'));
const publicKeyOf = (hex) => createPublicKey({
  key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(hex, 'hex')]), format: 'der', type: 'spki'
});

const post = async (pilot, url, payload) => {
  const res = await call(pilot, 'POST', url, payload);
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
};
const terms = async (pilot) => json(await call(pilot, 'GET', '/game/casino'));
const claimsIn = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
const OK = 'CASINO_SERVICE_RESULT_OK';
const result = (name) => `CASINO_SERVICE_RESULT_${name}`;

// A pilot with `balance` credits docked at a casino whose docking fee is already paid.
async function docked(balance = 5000) {
  const pilot = await newPilot('Casino');
  const stationId = randomUUID();
  await setCredits(pilot, 500);
  const berth = await buyCasinoBerth(pilot, stationId);
  assert.equal(berth.statusCode, 200, berth.body);
  await setCredits(pilot, balance);
  return { pilot, stationId, receipt: () => casinoReceipt(pilot, stationId) };
}

describe('casino contract vectors', () => {
  test('the race ticket is signed over the contract bytes', () => {
    const { public_key_hex: hex, vectors } = golden('casino_race_ticket');
    for (const { body, signing_bytes_hex: bytes } of vectors) {
      const payload = canonicalTicketPayload({
        issuerKeyId: body.issuer_key_id,
        pilotId: body.pilot_id,
        stationEntityId: body.station_entity_id,
        systemH3: body.system_h3,
        entryFeeCredits: body.entry_fee_credits,
        prizeCredits: body.prize_credits,
        targetMs: body.target_ms,
        issuedAtMs: body.issued_at_ms,
        expiresAtMs: body.expires_at_ms,
        nonce: Buffer.from(body.nonce, 'base64')
      });
      assert.equal(payload.toString('hex'), bytes);
      assert.ok(verify(null, payload, publicKeyOf(hex), Buffer.from(body.signature, 'base64')));
    }
  });

  test('the engine\'s race claim verifies, and the invalid bodies do not', () => {
    const { public_key_hex: hex, vectors, invalid } = golden('casino_race_claim');
    const publicKey = publicKeyOf(hex);
    for (const { body, signing_bytes_hex: bytes } of vectors) {
      const claim = raceClaimFrom(body);
      assert.equal(canonicalRaceClaimPayload(claim).toString('hex'), bytes);
      assert.ok(verifyRaceClaim(claim, { pilotId: body.pilotId, publicKey }));
    }
    for (const { name, body } of invalid) {
      assert.equal(verifyRaceClaim(raceClaimFrom(body), { pilotId: body.pilotId ?? 'pilot-1', publicKey }), false, name);
    }
  });

  test('a casino\'s hail receipt signs its dockable kind at the end', () => {
    const { public_key_hex: hex, vectors } = golden('station_hail_receipt');
    for (const name of ['casino-berth', 'casino-loan']) {
      const { body, signing_bytes_hex: bytes } = vectors.find((vector) => vector.name === name);
      const receipt = { controllingFactionId: '', ...body };
      assert.equal(canonicalHailReceiptPayload(receipt).toString('hex'), bytes);
      assert.ok(verifyHailReceipt(receipt, publicKeyOf(hex)));
      assert.equal(verifyHailReceipt({ ...receipt, dockableKind: undefined }, publicKeyOf(hex)), false, 'without the kind');
    }
  });
});

describe('the casino\'s docking fee', () => {
  test('is paid as a berth permit from the casino\'s hail receipt, and a docking without it is refused', async () => {
    const pilot = await newPilot('Casino');
    const stationId = randomUUID();
    await setCredits(pilot, 500);
    const unpaid = await call(pilot, 'POST', '/game/casino/loan', { dockedReceipt: casinoReceipt(pilot, stationId) });
    assert.equal(unpaid.statusCode, 402, unpaid.body);
    assert.deepEqual([json(unpaid).code, json(unpaid).fee_credits], ['berth_fee_unpaid', 500]);
    const bought = await buyCasinoBerth(pilot, stationId);
    assert.equal(bought.statusCode, 200, bought.body);
    assert.deepEqual([json(bought).fee_credits, json(bought).charged_credits, json(bought).permit.fee_credits], [500, 500, 500]);
    assert.equal(await credits(pilot), 0);
  });

  test('is waived for a pilot who comes to hand in a bounty of that casino', async () => {
    const pilot = await newPilot('Casino');
    const stationId = randomUUID();
    const missionId = randomUUID();
    await app.prisma.playerMission.create({
      data: {
        playerId: pilot.id, missionId, originStationId: stationId,
        offer: {
          type: 'MISSION_TYPE_BOUNTY', origin_station_id: stationId, destination_station_id: stationId,
          duration_limit_ms: 3_600_000
        }
      }
    });
    // Not before the fugitive is captured.
    assert.equal((await buyCasinoBerth(pilot, stationId)).statusCode, 402);
    await app.prisma.combatLedger.create({
      data: {
        nonce: randomUUID().replaceAll('-', ''), pilotId: pilot.id, outcome: 1, settledAt: new Date(), summaryJson: {},
        bountyMissionId: missionId
      }
    });
    const bought = await buyCasinoBerth(pilot, stationId);
    assert.equal(bought.statusCode, 200, bought.body);
    assert.deepEqual([json(bought).fee_credits, json(bought).charged_credits], [0, 0]);
  });

  test('is not waived for a captured bounty that is past handing in', async () => {
    const pilot = await newPilot('Casino');
    const stationId = randomUUID();
    const missionId = randomUUID();
    await app.prisma.playerMission.create({
      data: {
        playerId: pilot.id, missionId, originStationId: stationId, acceptedAt: new Date(Date.now() - 30 * 86_400_000),
        offer: {
          type: 'MISSION_TYPE_BOUNTY', origin_station_id: stationId, destination_station_id: stationId,
          duration_limit_ms: 3_600_000
        }
      }
    });
    await app.prisma.combatLedger.create({
      data: {
        nonce: randomUUID().replaceAll('-', ''), pilotId: pilot.id, outcome: 1, settledAt: new Date(), summaryJson: {},
        bountyMissionId: missionId
      }
    });
    const res = await buyCasinoBerth(pilot, stationId);
    assert.equal(res.statusCode, 402, res.body);
    assert.equal(json(res).fee_credits, 500);
  });

  test('is not sold to a pilot the house has banned', async () => {
    const pilot = await newPilot('Casino');
    await setCredits(pilot, 500);
    await app.prisma.guildBan.create({
      data: { playerId: pilot.id, guildId: 'casino-house', until: new Date(Date.now() + 60_000), offences: 1, lastOffenceAt: new Date() }
    });
    const res = await buyCasinoBerth(pilot, randomUUID());
    assert.equal(res.statusCode, 403, res.body);
    assert.deepEqual([json(res).code, json(res).guild_id], ['station_locked_out', 'casino-house']);
    assert.equal(await credits(pilot), 500);
  });
});

// The catalog of casinoReceipt is what the engine signs for a casino's workshop.
describe('the workshop', () => {
  test('sells only its two parts, at tier 5, in Artisan grade', async () => {
    const { pilot, receipt } = await docked(1_000_000);
    const buy = async (componentType, targetTier, qualityGrade) => json(await call(pilot, 'POST', '/ship/upgrade', {
      componentType, targetTier, qualityGrade, dockedReceipt: receipt()
    })).code;
    assert.equal(await buy('ENGINES', 4, 'ARTISAN'), 'tier_not_stocked');
    assert.equal(await buy('ENGINES', 5, 'BASIC'), 'quality_not_stocked');
    assert.equal(await buy('SHIELDS', 2, 'ARTISAN'), 'component_not_stocked');
    assert.equal(await buy('LANDER', 1, 'ARTISAN'), 'component_not_stocked');
    assert.equal(await credits(pilot), 1_000_000);
  });

  test('an Artisan tier 5 engine, and no other, brings a hyper jump back after 10 hours', () => {
    const returnOf = (tier, quality) => computeShipAttributes([{ type: 'ENGINES', tier, quality }]).hyper_jump_return_ms;
    assert.equal(returnOf(5, 'ARTISAN'), 36_000_000);
    for (const [tier, quality] of [[4, 'ARTISAN'], [5, 'BASIC'], [5, 'CHEAP']]) assert.equal(returnOf(tier, quality), undefined);
  });

  test('an overdrive does not change how soon a hyper jump comes back', () => {
    const engineer = { crewClass: 'ENGINEER', rank: 'MASTER', morale: 75, status: 'ACTIVE', quirkId: 'Q01', juryRigComponentTypes: ['ENGINES'] };
    const overdriven = (tier) => computeShipAttributes([{ type: 'ENGINES', tier, quality: 'ARTISAN' }], 0, [], [engineer]);
    const four = overdriven(4);
    // The overdrive does lift the engine: it flies as a tier 5 one.
    assert.equal(four.max_speed_mps, overdriven(5).max_speed_mps);
    assert.equal(four.hyper_jump_return_ms, undefined);
    assert.equal(overdriven(5).hyper_jump_return_ms, 36_000_000);
  });
});

describe('the race', () => {
  test('sells a signed ticket for the entry fee, and pays a won run once', async () => {
    const { pilot, receipt } = await docked(250);
    const bought = await post(pilot, '/game/casino/race', { dockedReceipt: receipt() });
    assert.deepEqual([bought.result, bought.credits_charged, bought.credits_received], [OK, 250, 0]);
    const { ticket } = bought;
    assert.deepEqual([ticket.prize_credits, ticket.target_ms, ticket.expires_at_ms - ticket.issued_at_ms], [1000, 75_000, 600_000]);
    assert.ok(verify(null, canonicalTicketPayload({
      issuerKeyId: ticket.issuer_key_id,
      pilotId: ticket.pilot_id,
      stationEntityId: ticket.station_entity_id,
      systemH3: ticket.system_h3,
      entryFeeCredits: ticket.entry_fee_credits,
      prizeCredits: ticket.prize_credits,
      targetMs: ticket.target_ms,
      issuedAtMs: ticket.issued_at_ms,
      expiresAtMs: ticket.expires_at_ms,
      nonce: Buffer.from(ticket.nonce, 'base64')
    }), voucherPublicKey, Buffer.from(ticket.signature, 'base64')));

    const claim = raceClaim(pilot, ticket);
    const [first, second] = await Promise.all([1, 2].map(() => post(pilot, '/game/casino/race/settle', { claim })));
    for (const settled of [first, second]) assert.deepEqual([settled.result, settled.credits_received], [OK, 1000]);
    assert.equal(await credits(pilot), 1000);
    assert.equal((await terms(pilot)).daily_prize_paid_credits, 1000);
  });

  test('answers the ticket still good again, and charges no second fee', async () => {
    const { pilot, receipt, stationId } = await docked(1000);
    const buy = () => post(pilot, '/game/casino/race', { dockedReceipt: receipt() });
    const [first, second] = await Promise.all([buy(), buy()]);
    assert.deepEqual([first.result, second.result], [OK, OK]);
    assert.deepEqual([first.credits_charged, second.credits_charged].sort((a, b) => a - b), [0, 250]);
    assert.deepEqual(second.ticket, first.ticket);
    assert.equal(await credits(pilot), 750);
    assert.equal(await app.prisma.casinoRaceTicket.count({ where: { playerId: pilot.id, stationId } }), 1);

    await post(pilot, '/game/casino/race/settle', { claim: raceClaim(pilot, first.ticket, 2) });
    const next = await buy();
    assert.equal(next.credits_charged, 250, 'a settled ticket is not answered again');
    assert.notEqual(next.ticket.nonce, first.ticket.nonce);
  });

  test('refuses an unsold ticket, another pilot\'s claim and a bad signature, and charges a pilot who cannot pay nothing', async () => {
    const { pilot, receipt } = await docked(0);
    const refused = await post(pilot, '/game/casino/race', { dockedReceipt: receipt() });
    assert.equal(refused.result, result('INSUFFICIENT_CREDITS'));
    assert.equal(refused.ticket, undefined);
    const unsold = { nonce: Buffer.alloc(16, 1).toString('base64'), station_entity_id: randomUUID() };
    const other = await newPilot('Casino');
    for (const claim of [raceClaim(pilot, unsold), raceClaim(other, unsold), { ...raceClaim(pilot, unsold), outcome: 2 }]) {
      assert.equal((await post(pilot, '/game/casino/race/settle', { claim })).result, result('REJECTED'));
    }
    assert.equal(await credits(pilot), 0);
  });

  test('never pays past the day\'s limit, and sells no ticket whose prize would not fit', async () => {
    const { pilot, receipt } = await docked(10_000);
    const buy = () => post(pilot, '/game/casino/race', { dockedReceipt: receipt() });
    const tickets = [];
    // A ticket still good is answered again, so each is let expire: it stays running until its run could not end.
    const buyRunning = async () => {
      const { ticket } = await buy();
      await app.prisma.casinoRaceTicket.update({
        where: { nonce: Buffer.from(ticket.nonce, 'base64') }, data: { expiresAt: new Date(Date.now() - 1_000) }
      });
      tickets.push(ticket);
    };
    for (let i = 0; i < 5; i += 1) await buyRunning();
    assert.equal((await buy()).result, result('DAILY_PRIZE_LIMIT'), 'the running tickets reserve the day');
    await post(pilot, '/game/casino/race/settle', { claim: raceClaim(pilot, tickets.pop(), 2) });
    await buyRunning();
    for (const ticket of tickets) await post(pilot, '/game/casino/race/settle', { claim: raceClaim(pilot, ticket) });
    assert.equal((await buy()).result, result('DAILY_PRIZE_LIMIT'));
    assert.equal((await terms(pilot)).daily_prize_paid_credits, 5000);
    assert.equal(await credits(pilot), 10_000 - 6 * 250 + 5000);
  });

  test('is settled by the engine\'s ship state report too', async () => {
    const { pilot, receipt } = await docked(250);
    const { ticket } = await post(pilot, '/game/casino/race', { dockedReceipt: receipt() });
    const claim = raceClaim(pilot, ticket);
    const message = ShipStateReport.create({
      pilotId: pilot.id,
      state: { position: { latitude: 37.7749, longitude: -122.4194, speedMps: 0, headingDeg: 90 }, stateOrder: '1000' },
      casinoRaceClaims: [{
        pilotId: claim.pilotId,
        ticketNonce: Buffer.from(claim.ticketNonce, 'base64'),
        stationEntityId: Buffer.from(claim.stationEntityId.replaceAll('-', ''), 'hex'),
        outcome: claim.outcome,
        elapsedMs: String(claim.elapsedMs),
        finishedAtMs: String(claim.finishedAtMs),
        signature: Buffer.from(claim.signature, 'base64')
      }],
      casinoCollectorCameAtMs: '1791811012345'
    });
    const send = async () => {
      const res = await app.inject({
        method: 'POST', url: '/internal/v1/rtse/ship-state',
        headers: { ...internalRtseHeaders, 'content-type': 'application/x-protobuf' },
        payload: Buffer.from(ShipStateReport.encode(message).finish())
      });
      assert.equal(res.statusCode, 200, res.body);
      return ShipStateReportAck.decode(res.rawPayload).status;
    };
    assert.equal(await send(), ShipStateReportStatus.SHIP_STATE_REPORT_STATUS_APPLIED);
    assert.equal(await send(), ShipStateReportStatus.SHIP_STATE_REPORT_STATUS_SUPERSEDED);
    assert.equal(await credits(pilot), 1000);
    assert.equal((await identityClaims(app.prisma, pilot.id, { hull_tier: 1 })).casino_collector_came_ms, 1791811012345);
  });

  test('is sold only at a casino', async () => {
    const pilot = await newPilot('Casino');
    await setCredits(pilot, 1000);
    const res = await call(pilot, 'POST', '/game/casino/race', { dockedReceipt: dockedReceipt(pilot) });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(json(res).code, 'docked_receipt_invalid');
  });
});

describe('grand leave', () => {
  const moraleOf = async (member) => (await app.prisma.crewMember.findUnique({ where: { id: member.id } })).morale;

  test('lifts every member aboard below full morale, for a price per head, once a day', async () => {
    const { pilot, receipt } = await docked(1000);
    const low = await addCrew(pilot, { morale: 60 });
    const high = await addCrew(pilot, { crewClass: 'GUNNER', morale: 95 });
    const held = await addCrew(pilot, { crewClass: 'DOCTOR', morale: 60, detainedUntil: new Date(Date.now() + 600_000) });
    const taken = await post(pilot, '/game/casino/leave', { dockedReceipt: receipt() });
    assert.equal(taken.result, OK);
    assert.equal(taken.credits_charged, 100);
    assert.equal(taken.docking.applied, true);
    assert.equal(claimsIn(taken.token).wallet_credits, 900);
    assert.deepEqual([await moraleOf(low), await moraleOf(high), await moraleOf(held)], [100, 100, 60]);
    assert.equal(taken.terms.leave_used_today, true);
    await app.prisma.crewMember.update({ where: { id: low.id }, data: { morale: 60 } });
    const again = await post(pilot, '/game/casino/leave', { dockedReceipt: receipt() });
    assert.deepEqual([again.result, again.credits_charged], [result('LEAVE_USED'), 0]);
    assert.equal(await credits(pilot), 900);
  });

  test('charges nothing with nobody to lift or too few credits', async () => {
    const { pilot, receipt } = await docked(10);
    assert.equal((await post(pilot, '/game/casino/leave', { dockedReceipt: receipt() })).result, result('LEAVE_NOT_NEEDED'));
    const low = await addCrew(pilot, { morale: 60 });
    assert.equal((await post(pilot, '/game/casino/leave', { dockedReceipt: receipt() })).result, result('INSUFFICIENT_CREDITS'));
    assert.equal(await moraleOf(low), 60);
    assert.equal(await credits(pilot), 10);
  });
});

describe('the house\'s loan', () => {
  test('is lent once at a time and repaid in full from outside by hail', async () => {
    const { pilot, receipt } = await docked(0);
    const lent = await post(pilot, '/game/casino/loan', { dockedReceipt: receipt() });
    assert.deepEqual([lent.result, lent.credits_received], [OK, 2000]);
    assert.equal(lent.terms.loan.due_at_ms - lent.terms.loan.taken_at_ms, 259_200_000);
    assert.equal((await post(pilot, '/game/casino/loan', { dockedReceipt: receipt() })).result, result('LOAN_OUTSTANDING'));
    assert.equal((await identityClaims(app.prisma, pilot.id, { hull_tier: 1 })).casino_loan_due_ms, lent.terms.loan.due_at_ms);
    const hailReceipt = casinoHail(pilot, { hailIntent: 8 });
    const repaid = await post(pilot, '/game/casino/loan/repay', { hailReceipt });
    assert.deepEqual([repaid.result, repaid.credits_charged, repaid.terms.loan], [OK, 2000, undefined]);
    assert.equal(await credits(pilot), 0);
    assert.equal((await post(pilot, '/game/casino/loan/repay', { hailReceipt })).result, result('NO_LOAN'));
    // A receipt that has paid one loan pays no other.
    await post(pilot, '/game/casino/loan', { dockedReceipt: receipt() });
    assert.equal((await post(pilot, '/game/casino/loan/repay', { hailReceipt })).result, result('REJECTED'));
    assert.equal(await credits(pilot), 2000);
    assert.equal((await post(pilot, '/game/casino/loan/repay', { dockedReceipt: receipt() })).result, OK);
  });

  test('refuses a berth once overdue, until it is repaid', async () => {
    const { pilot, stationId, receipt } = await docked(0);
    const lent = await post(pilot, '/game/casino/loan', { dockedReceipt: receipt() });
    assert.equal(claimsIn(lent.token).casino_loan_due_ms, lent.terms.loan.due_at_ms);
    await app.prisma.casinoLoan.update({ where: { playerId: pilot.id }, data: { dueAt: new Date(Date.now() - 1000) } });
    const refused = await buyCasinoBerth(pilot, stationId);
    assert.equal(refused.statusCode, 403, refused.body);
    assert.equal(json(refused).code, 'casino_loan_overdue');
    const wrong = await call(pilot, 'POST', '/game/casino/loan/repay', { hailReceipt: casinoHail(pilot) });
    assert.equal(json(wrong).code, 'hail_receipt_wrong_intent');
    const repaid = await post(pilot, '/game/casino/loan/repay', { hailReceipt: casinoHail(pilot, { hailIntent: 8 }) });
    assert.equal(repaid.result, OK);
    assert.equal(claimsIn(repaid.token).casino_loan_due_ms, undefined);
    assert.equal(claimsIn(repaid.token).wallet_credits, 0);
    assert.equal((await buyCasinoBerth(pilot, stationId)).statusCode, 200);
  });
});
