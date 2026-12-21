import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addCrew, app, berthHailReceipt, call, closeApp, json, newPilot, setCredits, undockReceipt } from './helpers.js';
import { expectConforms } from './schema-conformance.js';
import { BERTH_FEE_CREDITS, UNDOCK_RECEIPT_TTL_MS } from '../src/config/docking.js';
import { MERC_GUILD_ID } from '../src/config/guild.js';
import { flakyDeparture } from '../src/lib/crew-docking.js';

// Every answer of the dock and undock routes, proved against the OpenAPI document (src/schemas/dock.js, src/schemas/undock.js).

before(async () => { await app.ready(); });
after(closeApp);

const MIN = 60_000;
const payHail = (pilot, hailReceipt, extra = {}) => call(pilot, 'POST', '/game/dock/berth', { hailReceipt, ...extra });
const listPermits = (pilot) => call(pilot, 'GET', '/game/dock/berth/permits');
const permitRows = (pilot) => app.prisma.berthPermit.findMany({ where: { playerId: pilot.id } });

// Runs `fn` with the service's voucher key unset, as when INTEL_VOUCHER_PRIVATE_KEY_FILE is not configured.
async function withoutVoucherKey(fn) {
  const key = app.intelVoucherKey;
  app.intelVoucherKey = null;
  try {
    await fn();
  } finally {
    app.intelVoucherKey = key;
  }
}

// Runs `fn` with the engine claim public key unset, as when CLAIM_PUBLIC_KEY is not configured.
async function withoutClaimKey(fn) {
  const configured = app.claimKey;
  app.claimKey = null;
  try {
    await fn();
  } finally {
    app.claimKey = configured;
  }
}

describe('GET /game/dock/berth/permits', () => {
  test('answers the fee and no permits, then the permit a payment bought', async () => {
    const pilot = await newPilot('PermitsList');
    await setCredits(pilot, 700);
    const empty = await listPermits(pilot);
    assert.equal(empty.statusCode, 200, empty.body);
    assert.deepEqual(await expectConforms(empty, 'GET', '/game/dock/berth/permits'), { fee_credits: BERTH_FEE_CREDITS, permits: [], credits: 700 });

    const bought = await payHail(pilot, berthHailReceipt(pilot));
    assert.equal(bought.statusCode, 200, bought.body);
    const listed = await listPermits(pilot);
    assert.equal(listed.statusCode, 200, listed.body);
    const answer = await expectConforms(listed, 'GET', '/game/dock/berth/permits');
    assert.equal(answer.permits.length, 1);
    assert.deepEqual(answer.permits[0], json(bought).permit);
    assert.equal(answer.credits, 700 - BERTH_FEE_CREDITS);
  });

  test('answers 503 berth_permit_key_not_configured without the voucher key, and 401 without a session', async () => {
    const pilot = await newPilot('PermitsNoKey');
    await withoutVoucherKey(async () => {
      const res = await listPermits(pilot);
      assert.equal(res.statusCode, 503, res.body);
      assert.equal((await expectConforms(res, 'GET', '/game/dock/berth/permits')).code, 'berth_permit_key_not_configured');
    });
    const anonymous = await app.inject({ method: 'GET', url: '/game/dock/berth/permits' });
    assert.equal(anonymous.statusCode, 401);
    await expectConforms(anonymous, 'GET', '/game/dock/berth/permits');
  });
});

describe('POST /game/dock/berth', () => {
  test('buys a permit, and answers the same permit uncharged to a repeat of the receipt', async () => {
    const pilot = await newPilot('BerthBuy');
    await setCredits(pilot, 1200);
    const hail = berthHailReceipt(pilot);
    const first = await payHail(pilot, hail);
    assert.equal(first.statusCode, 200, first.body);
    const bought = await expectConforms(first, 'POST', '/game/dock/berth');
    assert.deepEqual(
      [bought.success, bought.station_id, bought.fee_credits, bought.charged_credits, bought.replayed, bought.credits],
      [true, hail.stationEntityId, BERTH_FEE_CREDITS, BERTH_FEE_CREDITS, false, 700]
    );
    assert.equal(bought.permit.station_entity_id, hail.stationEntityId);

    const second = await payHail(pilot, hail, { stationId: hail.stationEntityId });
    assert.equal(second.statusCode, 200, second.body);
    const replay = await expectConforms(second, 'POST', '/game/dock/berth');
    assert.deepEqual([replay.charged_credits, replay.replayed, replay.credits], [0, true, 700]);
    assert.deepEqual(replay.permit, bought.permit);
    assert.equal((await permitRows(pilot)).length, 1);
  });

  test('refuses a fee the pilot cannot pay with 402 insufficient_credits', async () => {
    const pilot = await newPilot('BerthBroke');
    await setCredits(pilot, BERTH_FEE_CREDITS - 1);
    const res = await payHail(pilot, berthHailReceipt(pilot));
    assert.equal(res.statusCode, 402, res.body);
    const answer = await expectConforms(res, 'POST', '/game/dock/berth');
    assert.deepEqual([answer.code, answer.fee_credits, answer.credits], ['insufficient_credits', BERTH_FEE_CREDITS, BERTH_FEE_CREDITS - 1]);
  });

  test('refuses a receipt that is not a valid berth hail of this pilot with 403 and its code', async () => {
    const pilot = await newPilot('BerthRefused');
    await setCredits(pilot, 1000);
    const other = await newPilot('BerthOther');
    const refused = async (hail, code, extra) => {
      const res = await payHail(pilot, hail, extra);
      assert.equal(res.statusCode, 403, res.body);
      assert.equal((await expectConforms(res, 'POST', '/game/dock/berth')).code, code);
    };
    await refused(berthHailReceipt(other), 'hail_receipt_invalid');
    await refused(berthHailReceipt(pilot, { hailIntent: 2 }), 'hail_receipt_wrong_intent');
    await refused(berthHailReceipt(pilot), 'hail_receipt_wrong_station', { stationId: randomUUID() });
    await refused(berthHailReceipt(pilot, { issuedAtMs: Date.now() - 61_000 }), 'hail_receipt_expired');
    assert.deepEqual(await permitRows(pilot), []);
  });

  test('refuses a pilot the yard has locked out or the guild has banned with 403 station_locked_out', async () => {
    const locked = await newPilot('BerthLocked');
    await setCredits(locked, 1000);
    const hail = berthHailReceipt(locked);
    await app.prisma.stationLockout.create({
      data: { playerId: locked.id, stationId: hail.stationEntityId, until: new Date(Date.now() + 30 * MIN), tier: 0 }
    });
    const lockout = await payHail(locked, hail);
    assert.equal(lockout.statusCode, 403, lockout.body);
    const lockoutBody = await expectConforms(lockout, 'POST', '/game/dock/berth');
    assert.equal(lockoutBody.code, 'station_locked_out');
    assert.equal(lockoutBody.station_id, hail.stationEntityId);
    assert.equal(lockoutBody.guild_id, undefined);

    const banned = await newPilot('BerthBanned');
    await setCredits(banned, 1000);
    await app.prisma.guildBan.create({
      data: { playerId: banned.id, guildId: MERC_GUILD_ID, until: new Date(Date.now() + 30 * MIN), offences: 1, lastOffenceAt: new Date() }
    });
    const ban = await payHail(banned, berthHailReceipt(banned));
    assert.equal(ban.statusCode, 403, ban.body);
    const banBody = await expectConforms(ban, 'POST', '/game/dock/berth');
    assert.equal(banBody.code, 'station_locked_out');
    assert.equal(banBody.guild_id, MERC_GUILD_ID);
  });

  test('refuses a malformed request with 400, an unauthenticated one with 401, and answers 503 without the keys', async () => {
    const pilot = await newPilot('BerthMalformed');
    await setCredits(pilot, 1000);
    const malformed = await call(pilot, 'POST', '/game/dock/berth', {});
    assert.equal(malformed.statusCode, 400, malformed.body);
    assert.equal((await expectConforms(malformed, 'POST', '/game/dock/berth')).code, 'FST_ERR_VALIDATION');

    const anonymous = await app.inject({ method: 'POST', url: '/game/dock/berth', payload: { hailReceipt: berthHailReceipt(pilot) } });
    assert.equal(anonymous.statusCode, 401);
    await expectConforms(anonymous, 'POST', '/game/dock/berth');

    await withoutVoucherKey(async () => {
      const res = await payHail(pilot, berthHailReceipt(pilot));
      assert.equal(res.statusCode, 503, res.body);
      assert.equal((await expectConforms(res, 'POST', '/game/dock/berth')).code, 'berth_permit_key_not_configured');
    });
    await withoutClaimKey(async () => {
      const res = await payHail(pilot, berthHailReceipt(pilot));
      assert.equal(res.statusCode, 503, res.body);
      assert.equal((await expectConforms(res, 'POST', '/game/dock/berth')).error, 'CLAIM_KEY_NOT_CONFIGURED');
    });
    assert.deepEqual(await permitRows(pilot), []);
  });
});

// An id whose FLAKY roll at `station` departs in the 15-minute window of `at` (tests/crew-undock.test.js).
function flakyId(station, at, morale = 70) {
  let id;
  do { id = randomUUID(); } while (!flakyDeparture({ id, quirkId: 'Q12', morale }, station, at));
  return id;
}

describe('POST /game/ship/undock', () => {
  const undock = (pilot, receipt) => call(pilot, 'POST', '/game/ship/undock', { undockReceipt: receipt });

  test('applies a receipt: who left, when, and a token; a repeat answers the same', async () => {
    const pilot = await newPilot('UndockApply');
    const station = randomUUID();
    const at = Date.now() - 1000;
    const leaving = await addCrew(pilot, { id: flakyId(station, at), quirkId: 'Q12', morale: 70, crewClass: 'PILOT' });
    const receipt = undockReceipt(pilot, { stationEntityId: station, undockedAtMs: at, dockedAtMs: at - 60_000 });

    const first = await undock(pilot, receipt);
    assert.equal(first.statusCode, 200, first.body);
    const applied = await expectConforms(first, 'POST', '/game/ship/undock');
    assert.deepEqual([applied.undocked_at_ms, applied.departed_crew, applied.replayed], [at, [leaving.id], false]);
    assert.equal(typeof applied.token, 'string');

    const second = await undock(pilot, receipt);
    assert.equal(second.statusCode, 200, second.body);
    const replay = await expectConforms(second, 'POST', '/game/ship/undock');
    assert.deepEqual([replay.undocked_at_ms, replay.departed_crew, replay.replayed], [at, [leaving.id], true]);
  });

  test('answers a receipt that sends nobody away with an empty departed_crew', async () => {
    const pilot = await newPilot('UndockEmpty');
    const res = await undock(pilot, undockReceipt(pilot));
    assert.equal(res.statusCode, 200, res.body);
    const answer = await expectConforms(res, 'POST', '/game/ship/undock');
    assert.deepEqual([answer.departed_crew, answer.replayed], [[], false]);
  });

  test('refuses another pilot\'s receipt and a stale one with 403 and its code', async () => {
    const pilot = await newPilot('UndockRefused');
    const other = await newPilot('UndockOther');
    const foreign = await undock(pilot, undockReceipt(other));
    assert.equal(foreign.statusCode, 403, foreign.body);
    assert.equal((await expectConforms(foreign, 'POST', '/game/ship/undock')).code, 'undock_receipt_invalid');

    const at = Date.now() - UNDOCK_RECEIPT_TTL_MS - 5_000;
    const stale = await undock(pilot, undockReceipt(pilot, { undockedAtMs: at, dockedAtMs: at - 1000 }));
    assert.equal(stale.statusCode, 403, stale.body);
    assert.equal((await expectConforms(stale, 'POST', '/game/ship/undock')).code, 'undock_receipt_expired');
  });

  test('refuses a malformed request with 400, an unauthenticated one with 401, and answers 503 without the claim key', async () => {
    const pilot = await newPilot('UndockMalformed');
    const malformed = await call(pilot, 'POST', '/game/ship/undock', {});
    assert.equal(malformed.statusCode, 400, malformed.body);
    assert.equal((await expectConforms(malformed, 'POST', '/game/ship/undock')).code, 'FST_ERR_VALIDATION');

    const anonymous = await app.inject({ method: 'POST', url: '/game/ship/undock', payload: { undockReceipt: undockReceipt(pilot) } });
    assert.equal(anonymous.statusCode, 401);
    await expectConforms(anonymous, 'POST', '/game/ship/undock');

    await withoutClaimKey(async () => {
      const res = await undock(pilot, undockReceipt(pilot));
      assert.equal(res.statusCode, 503, res.body);
      assert.equal((await expectConforms(res, 'POST', '/game/ship/undock')).error, 'CLAIM_KEY_NOT_CONFIGURED');
    });
  });
});
