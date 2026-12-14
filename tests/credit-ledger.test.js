import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { app, buyBerth, call, closeApp, newPilot, setCredits } from './helpers.js';
import { ACCOUNT_STARTING_CREDITS } from '../src/config/auth.js';
import { BERTH_FEE_CREDITS } from '../src/config/docking.js';
import { changeCredits, CREDIT_REASONS } from '../src/lib/credits.js';

const rowsOf = (pilot) => app.prisma.creditLedger.findMany({
  where: { playerId: pilot.id },
  orderBy: { id: 'asc' },
  select: { amount: true, balanceAfter: true, reason: true, referenceId: true }
});
const balanceOf = async (pilot) => (await app.prisma.player.findUnique({ where: { id: pilot.id } })).credits;
const change = (pilot, amount, options = {}) => app.prisma.$transaction(
  (tx) => changeCredits(tx, pilot.id, amount, { reason: CREDIT_REASONS.TRADE_SALE, ...options }));

describe('the credit ledger', () => {
  before(async () => { await app.ready(); });
  after(async () => { await closeApp(); });

  test('nothing in src writes a balance except through src/lib/credits.js', () => {
    const src = new URL('../src/', import.meta.url);
    const write = /\bcredits:\s*\{\s*(increment|decrement|set)\b|data:\s*\{\s*credits\b/;
    const offenders = readdirSync(src, { recursive: true })
      .filter((path) => path.endsWith('.js') && !path.startsWith('lib/contracts/') && path !== 'lib/credits.js')
      .filter((path) => write.test(readFileSync(new URL(path, src), 'utf8')));
    assert.deepEqual(offenders, []);
  });

  test('a registered account opens with its starting credits on record', async () => {
    const pilot = await newPilot('Opening', { keepStartingCredits: true });
    assert.deepEqual(await rowsOf(pilot), [
      { amount: ACCOUNT_STARTING_CREDITS, balanceAfter: ACCOUNT_STARTING_CREDITS, reason: 'ACCOUNT_GRANT', referenceId: null }
    ]);
  });

  test('each change records its amount and the balance it left; a refused or empty one records nothing', async () => {
    const pilot = await newPilot('Changes');
    await app.prisma.creditLedger.deleteMany({ where: { playerId: pilot.id } });

    assert.equal(await change(pilot, 100, { referenceId: 'a' }), 100);
    assert.equal(await change(pilot, -30), 70);
    assert.equal(await change(pilot, -71), null);
    assert.equal(await change(pilot, 10, { where: { credits: { lte: 0 } } }), null);
    assert.equal(await change(pilot, 0), 70);

    assert.equal(await balanceOf(pilot), 70);
    assert.deepEqual(await rowsOf(pilot), [
      { amount: 100, balanceAfter: 100, reason: 'TRADE_SALE', referenceId: 'a' },
      { amount: -30, balanceAfter: 70, reason: 'TRADE_SALE', referenceId: null }
    ]);
  });

  test('a row is written in the same transaction as its change', async () => {
    const pilot = await newPilot('Rollback');
    await app.prisma.creditLedger.deleteMany({ where: { playerId: pilot.id } });
    await assert.rejects(app.prisma.$transaction(async (tx) => {
      await changeCredits(tx, pilot.id, 100, { reason: CREDIT_REASONS.TRADE_SALE });
      throw new Error('later step failed');
    }), /later step failed/);
    assert.equal(await balanceOf(pilot), 0);
    assert.deepEqual(await rowsOf(pilot), []);
  });

  test('a trade sale and a berth fee each leave one row naming what they were for', async () => {
    const pilot = await newPilot('Routes');
    await app.prisma.creditLedger.deleteMany({ where: { playerId: pilot.id } });
    await app.prisma.spaceHarbor.update({ where: { playerId: pilot.id }, data: { metalStock: 5 } });

    const sold = await call(pilot, 'POST', '/game/trade/sell', { resource: 'METAL', quantity: 5 });
    assert.equal(sold.statusCode, 200, sold.body);
    await setCredits(pilot, BERTH_FEE_CREDITS);
    const station = randomUUID();
    assert.equal((await buyBerth(pilot, station)).statusCode, 200);

    const rows = await rowsOf(pilot);
    assert.deepEqual(rows.map(({ referenceId, ...row }) => row), [
      { amount: 50, balanceAfter: 50, reason: 'TRADE_SALE' },
      { amount: -BERTH_FEE_CREDITS, balanceAfter: 0, reason: 'BERTH_FEE' }
    ]);
    assert.equal(rows[0].referenceId, JSON.parse(sold.body).trade.id);
    assert.match(rows[1].referenceId, /^[0-9a-f]{32}$/);
  });
});
