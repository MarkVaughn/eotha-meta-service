import fp from 'fastify-plugin';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { DEFAULT_POOL_SIZE, REQUEST_TRANSACTION } from '../config/database.js';

// Prisma 7 talks to PostgreSQL through node-postgres (the driver adapter) instead of its Rust query engine, which read
// these settings from the connection URL. For the same DATABASE_URL:
// - queries address the URL's `schema` (default `public`), as the engine did;
// - a `connection_limit` in the URL still sets the pool size (unset or invalid, DEFAULT_POOL_SIZE);
// - a connection attempt gives up after 5 s (node-postgres would wait forever) and an idle connection is kept for
//   300 s (node-postgres would close it after 10 s), the engine's defaults.
export function pgAdapterArgs(databaseUrl) {
  const params = new URL(databaseUrl).searchParams;
  const limit = Number.parseInt(params.get('connection_limit') ?? '', 10);
  const max = limit > 0 ? limit : DEFAULT_POOL_SIZE;
  const pool = { connectionString: databaseUrl, max, connectionTimeoutMillis: 5_000, idleTimeoutMillis: 300_000 };
  return [pool, { schema: params.get('schema') || 'public' }];
}

async function prismaPlugin(fastify, opts) {
  // Prisma 6 read DATABASE_URL itself and refused to connect without it; the service still cannot run without one.
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set: the service keeps all state in PostgreSQL.');

  const prisma = new PrismaClient({
    adapter: new PrismaPg(...pgAdapterArgs(databaseUrl)),
    transactionOptions: { ...REQUEST_TRANSACTION },
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error']
  });

  // All state lives in PostgreSQL, so the service cannot run without it. With the driver adapter $connect only sets up
  // the pool, so one round trip makes an unreachable database fail startup, as Prisma 6's $connect did.
  try {
    await prisma.$connect();
    await prisma.$queryRaw`SELECT 1`;
  } catch (err) {
    await prisma.$disconnect().catch(() => {});
    throw err;
  }
  fastify.log.info('🔌 Connected to PostgreSQL via Prisma');

  fastify.decorate('prisma', prisma);

  fastify.addHook('onClose', async (server) => {
    await server.prisma.$disconnect();
    fastify.log.info('🔌 Prisma disconnected');
  });
}

export default fp(prismaPlugin);
