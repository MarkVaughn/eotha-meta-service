import { Prisma } from '@prisma/client';
import { PRUNE_BATCH_SIZE, RETENTION_MS } from '../config/retention.js';

const HOUR_MS = 60 * 60 * 1000;

// The columns are TIMESTAMP without time zone holding UTC, whatever the session's time zone is.
const utc = (ms) => Prisma.sql`(${new Date(ms).toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

// One rule per table: `where(cutoffMs, table)` is the condition on the row `t` for it to go. Refresh tokens come before
// sessions, which cascade to whatever tokens they still have.
const RULES = [
  // The newest row of a pilot stays, so a balance always has its last change on record.
  {
    table: 'CreditLedger',
    keep: RETENTION_MS.creditLedger,
    where: (cutoff, table) => Prisma.sql`t."createdAt" < ${utc(cutoff)}
      AND EXISTS (SELECT 1 FROM ${table} n WHERE n."playerId" = t."playerId" AND n."id" > t."id")`
  },
  { table: 'ReputationLedger', keep: RETENTION_MS.reputationLedger, where: (cutoff) => Prisma.sql`t."createdAt" < ${utc(cutoff)}` },
  // The projection of the pilot's latest authority revision stays.
  {
    table: 'AuthorityProjection',
    keep: RETENTION_MS.authorityProjection,
    where: (cutoff, table) => Prisma.sql`t."createdAt" < ${utc(cutoff)}
      AND EXISTS (SELECT 1 FROM ${table} n WHERE n."playerId" = t."playerId" AND n."authorityRevision" > t."authorityRevision")`
  },
  // The current lease (the highest generation) holds the pilot's cargo and is never matched.
  {
    table: 'CargoLease',
    keep: RETENTION_MS.cargoLease,
    where: (cutoff, table) => Prisma.sql`EXISTS (SELECT 1 FROM ${table} n
      WHERE n."playerId" = t."playerId" AND n."generation" > t."generation" AND n."issuedAt" < ${utc(cutoff)})`
  },
  { table: 'UndockRecord', keep: RETENTION_MS.undockRecord, where: (cutoff) => Prisma.sql`t."createdAt" < ${utc(cutoff)}` },
  { table: 'MiningPermitRedemption', keep: RETENTION_MS.miningPermitRedemption, where: (cutoff) => Prisma.sql`t."createdAt" < ${utc(cutoff)}` },
  { table: 'BerthPermitRedemption', keep: RETENTION_MS.berthPermitRedemption, where: (cutoff) => Prisma.sql`t."createdAt" < ${utc(cutoff)}` },
  {
    table: 'PlayerIntelBudget',
    keep: RETENTION_MS.intelBudget,
    where: (cutoff) => Prisma.sql`t."hourEpoch" < ${BigInt(Math.floor(cutoff / HOUR_MS))}`
  },
  // An accepted unlock stays: it is what stops its mission being redeemed again.
  {
    table: 'PlayerMissionUnlock',
    keep: RETENTION_MS.intelUnlock,
    where: (cutoff) => Prisma.sql`NOT t."isAccepted" AND t."expiresAt" < ${utc(cutoff)}`
  },
  { table: 'RefreshToken', keep: RETENTION_MS.refreshToken, where: (cutoff) => Prisma.sql`t."expiresAt" < ${utc(cutoff)}` },
  { table: 'auth_session', keep: RETENTION_MS.authSession, where: (cutoff) => Prisma.sql`t."expiresAt" < ${utc(cutoff)}` },
  { table: 'auth_verification', keep: RETENTION_MS.verification, where: (cutoff) => Prisma.sql`t."expiresAt" < ${utc(cutoff)}` }
];

const quoted = (name) => `"${name.replaceAll('"', '""')}"`;

/**
 * Deletes the rows past their retention at `now`, in batches. `schema` is the database schema of the tables (raw SQL
 * does not get it from the client), and `keepGoing` is asked before each batch. Returns the rows removed per table.
 */
export async function pruneRecords(prisma, { schema = 'public', now = Date.now(), batchSize = PRUNE_BATCH_SIZE, keepGoing = () => true } = {}) {
  const removed = {};
  for (const rule of RULES) {
    const table = Prisma.raw(`${quoted(schema)}.${quoted(rule.table)}`);
    let count = batchSize;
    while (count === batchSize && keepGoing()) {
      count = await prisma.$executeRaw`DELETE FROM ${table} WHERE ctid IN
        (SELECT t.ctid FROM ${table} t WHERE ${rule.where(now - rule.keep, table)} LIMIT ${batchSize})`;
      if (count) removed[rule.table] = (removed[rule.table] ?? 0) + count;
    }
  }
  return removed;
}
