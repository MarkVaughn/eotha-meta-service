import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { app, closeApp, newPilot } from './helpers.js';
import { pruneRecords } from '../src/lib/prune.js';
import prunePlugin from '../src/plugins/prune.js';
import { pgAdapterArgs } from '../src/plugins/prisma.js';

// Every row here is dated around 2002, and the prune runs as of 2003, so no other test file's rows are old enough to go.
const NOW = Date.UTC(2003, 0, 1);
const OLD = new Date(Date.UTC(2001, 0, 1));
const RECENT = new Date(Date.UTC(2002, 11, 31, 12));
const HOUR_MS = 60 * 60 * 1000;
const SYSTEM = '8828308281fffff';

const [, { schema }] = pgAdapterArgs(process.env.DATABASE_URL);
const prune = () => pruneRecords(app.prisma, { schema, now: NOW, batchSize: 1 });
const nonce = () => randomBytes(16).toString('hex');

describe('pruning old records', () => {
  before(async () => { await app.ready(); });
  after(async () => { await closeApp(); });

  test('the audit tables lose old rows, keeping a balance its last change', async () => {
    const { id: playerId } = await newPilot('PruneAudit');
    await app.prisma.creditLedger.deleteMany({ where: { playerId } });
    await app.prisma.reputationLedger.deleteMany({ where: { playerId } });
    const entry = (referenceId, createdAt) => app.prisma.creditLedger.create({
      data: { playerId, amount: 1, balanceAfter: 1, reason: 'TRADE_SALE', referenceId, createdAt }
    });
    await entry('old-1', OLD);
    await entry('old-2', OLD);
    await entry('recent', RECENT);
    await entry('last', OLD);
    for (const [missionId, createdAt] of [['old', OLD], ['recent', RECENT]]) {
      await app.prisma.reputationLedger.create({ data: { playerId, missionId, reason: 'DEV_SEED', createdAt } });
    }
    for (const [authorityRevision, createdAt] of [[1n, OLD], [2n, RECENT], [3n, OLD]]) {
      await app.prisma.authorityProjection.create({ data: { playerId, authorityRevision, payload: Buffer.from('p'), createdAt } });
    }

    await prune();

    const where = { playerId };
    const credit = await app.prisma.creditLedger.findMany({ where, orderBy: { id: 'asc' } });
    assert.deepEqual(credit.map((row) => row.referenceId), ['recent', 'last']);
    assert.deepEqual((await app.prisma.reputationLedger.findMany({ where })).map((row) => row.missionId), ['recent']);
    const projections = await app.prisma.authorityProjection.findMany({ where, orderBy: { authorityRevision: 'asc' } });
    assert.deepEqual(projections.map((row) => row.authorityRevision), [2n, 3n]);
  });

  test('a cargo lease goes only once a newer one has long replaced it', async () => {
    const { id: playerId } = await newPilot('PruneLease');
    for (const [generation, issuedAt] of [[1, OLD], [2, OLD], [3, RECENT]]) {
      await app.prisma.cargoLease.create({ data: { id: randomUUID(), playerId, generation, lots: [], issuedAt } });
    }
    await prune();
    const leases = await app.prisma.cargoLease.findMany({ where: { playerId }, orderBy: { generation: 'asc' } });
    // Generation 2 is old itself, but was replaced only recently.
    assert.deepEqual(leases.map((lease) => lease.generation), [2, 3]);
  });

  test('redemptions, budgets and unlocks go after their windows; an accepted unlock stays', async () => {
    const { id: playerId } = await newPilot('PruneGuards');
    const permit = await app.prisma.berthPermit.create({
      data: {
        playerId, stationId: randomUUID(), systemH3: SYSTEM, feeCredits: 1, nonce: randomBytes(16),
        issuedAt: OLD, expiresAt: OLD, proof: 'HAIL'
      }
    });
    for (const createdAt of [OLD, RECENT]) {
      await app.prisma.undockRecord.create({
        data: {
          playerId, stationId: randomUUID(), systemH3: SYSTEM, controllingFactionId: '', dockedAtMs: 0n, undockedAtMs: 1n,
          nonce: nonce(), departedCrewIds: [], createdAt
        }
      });
      await app.prisma.miningPermitRedemption.create({
        data: { playerId, nonce: nonce(), systemH3: SYSTEM, factionId: 'alpha', expiresAt: createdAt, createdAt }
      });
      await app.prisma.berthPermitRedemption.create({ data: { playerId, proofNonce: nonce(), permitId: permit.id, createdAt } });
      await app.prisma.playerIntelBudget.create({ data: { playerId, hourEpoch: BigInt(Math.floor(createdAt.getTime() / HOUR_MS)) } });
    }
    for (const [intelId, expiresAt, isAccepted] of [['expired', OLD, false], ['accepted', OLD, true], ['recent', RECENT, false]]) {
      await app.prisma.playerMissionUnlock.create({
        data: {
          playerId, intelId, isAccepted, expiresAt, issuedAt: expiresAt, stationEntityId: randomUUID(), category: 1,
          systemH3: SYSTEM, voucherNonce: randomBytes(16)
        }
      });
    }

    await prune();

    const where = { playerId };
    for (const table of ['undockRecord', 'miningPermitRedemption', 'berthPermitRedemption']) {
      const rows = await app.prisma[table].findMany({ where });
      assert.deepEqual(rows.map((row) => row.createdAt), [RECENT], table);
    }
    const budgets = await app.prisma.playerIntelBudget.findMany({ where });
    assert.deepEqual(budgets.map((row) => row.hourEpoch), [BigInt(Math.floor(RECENT.getTime() / HOUR_MS))]);
    const unlocks = await app.prisma.playerMissionUnlock.findMany({ where, orderBy: { intelId: 'asc' } });
    assert.deepEqual(unlocks.map((row) => row.intelId), ['accepted', 'recent']);
    // The permit itself still covers a ship docked since it was bought.
    assert.ok(await app.prisma.berthPermit.findUnique({ where: { id: permit.id } }));
  });

  test('expired sign-in rows go; live ones stay', async () => {
    const { id: playerId } = await newPilot('PruneAuth');
    const session = (expiresAt) => app.prisma.authSession.create({ data: { userId: playerId, token: nonce(), expiresAt } });
    const dead = await session(OLD);
    const live = await session(RECENT);
    const token = (sessionId, expiresAt, usedAt = null) => app.prisma.refreshToken.create({
      data: { playerId, sessionId, tokenHash: nonce(), expiresAt, usedAt }
    });
    await token(dead.id, OLD);
    await token(live.id, OLD);
    // A used token that has not expired is what detects its reuse.
    const used = await token(live.id, RECENT, OLD);
    const identifier = `prune-test-${nonce()}`;
    for (const expiresAt of [OLD, RECENT]) {
      await app.prisma.verification.create({ data: { identifier, value: 'v', expiresAt } });
    }

    await prune();

    assert.equal(await app.prisma.authSession.findUnique({ where: { id: dead.id } }), null);
    assert.ok(await app.prisma.authSession.findUnique({ where: { id: live.id } }));
    const tokens = await app.prisma.refreshToken.findMany({ where: { sessionId: { in: [dead.id, live.id] } } });
    assert.deepEqual(tokens.map((row) => row.id), [used.id]);
    const verifications = await app.prisma.verification.findMany({ where: { identifier } });
    assert.deepEqual(verifications.map((row) => row.expiresAt), [RECENT]);
    await app.prisma.verification.deleteMany({ where: { identifier } });
  });

  test('a listening server prunes on a schedule until it closes', async () => {
    const server = Fastify();
    server.decorate('prisma', {});
    let runs = 0;
    let secondRun;
    const ranTwice = new Promise((resolve) => { secondRun = resolve; });
    await server.register(prunePlugin, {
      startDelayMs: 1,
      intervalMs: 1,
      prune: async () => {
        if (++runs === 2) secondRun();
        return {};
      }
    });
    await server.ready();
    assert.equal(runs, 0, 'a server that does not listen never prunes');
    await server.listen({ port: 0, host: '127.0.0.1' });
    // The plugin's timers are unref'd; the listening socket keeps the process waiting for them.
    await ranTwice;
    await server.close();
    const atClose = runs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(runs, atClose);
  });
});
