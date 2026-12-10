// The Prisma plugin on Prisma 7's node-postgres driver adapter: the connection settings it derives from DATABASE_URL,
// and the startup failures Prisma 6's engine gave for a missing or unreachable database.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import prismaPlugin, { pgAdapterArgs } from '../src/plugins/prisma.js';

describe('pgAdapterArgs', () => {
  test('keeps the Prisma 6 engine timeouts and the URL schema', () => {
    const url = 'postgresql://postgres:postgres@localhost:5432/eotha_meta?schema=public';
    const [pool, options] = pgAdapterArgs(url);
    assert.deepEqual(pool, { connectionString: url, max: 20, connectionTimeoutMillis: 5_000, idleTimeoutMillis: 300_000 });
    assert.deepEqual(options, { schema: 'public' });
  });

  test('defaults the schema to public, as the engine did', () => {
    const [, options] = pgAdapterArgs('postgresql://localhost:5432/eotha_meta');
    assert.deepEqual(options, { schema: 'public' });
  });

  test('addresses another schema named in the URL', () => {
    const [, options] = pgAdapterArgs('postgresql://localhost:5432/eotha_meta?schema=game');
    assert.deepEqual(options, { schema: 'game' });
  });

  test('a connection_limit in the URL caps the pool', () => {
    const [pool] = pgAdapterArgs('postgresql://localhost:5432/eotha_meta?schema=public&connection_limit=7');
    assert.equal(pool.max, 7);
  });

  test('without a valid connection_limit the pool has the default 20 connections', () => {
    for (const query of ['', '?connection_limit=', '?connection_limit=0', '?connection_limit=many']) {
      const [pool] = pgAdapterArgs(`postgresql://localhost:5432/eotha_meta${query}`);
      assert.equal(pool.max, 20, query);
    }
  });
});

describe('prisma plugin startup', () => {
  const withDatabaseUrl = async (value, run) => {
    const saved = process.env.DATABASE_URL;
    if (value === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = value;
    try {
      return await run();
    } finally {
      if (saved === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = saved;
    }
  };

  const start = async () => {
    const server = Fastify();
    server.register(prismaPlugin);
    try {
      await server.ready();
    } finally {
      await server.close().catch(() => {});
    }
  };

  test('refuses to start without DATABASE_URL', async () => {
    await withDatabaseUrl(undefined, () => assert.rejects(start(), /DATABASE_URL is not set/));
  });

  test('refuses to start when the database cannot be reached', async () => {
    // Port 1 on loopback refuses the connection at once.
    await withDatabaseUrl('postgresql://postgres:postgres@127.0.0.1:1/unreachable_test?schema=public', () => assert.rejects(start()));
  });
});
