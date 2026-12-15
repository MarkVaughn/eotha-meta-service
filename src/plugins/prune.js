import fp from 'fastify-plugin';
import { PRUNE_INTERVAL_MS, PRUNE_START_DELAY_MS } from '../config/retention.js';
import { pruneRecords } from '../lib/prune.js';
import { pgAdapterArgs } from './prisma.js';

// The daily prune of old rows. Every replica runs its own; the deletes are safe to overlap.
async function prunePlugin(fastify, {
  prune = pruneRecords, intervalMs = PRUNE_INTERVAL_MS, startDelayMs = PRUNE_START_DELAY_MS
}) {
  let timer;
  let running;
  let stopped = false;

  const run = async () => {
    try {
      const [, { schema }] = pgAdapterArgs(process.env.DATABASE_URL);
      const removed = await prune(fastify.prisma, { schema, keepGoing: () => !stopped });
      fastify.log.info({ removed }, 'Pruned old database records.');
    } catch (err) {
      fastify.log.error(err, 'Pruning old database records failed.');
    }
  };
  const schedule = (delayMs) => {
    timer = setTimeout(() => {
      running = run().then(() => {
        if (!stopped) schedule(intervalMs);
      });
    }, delayMs);
    timer.unref();
  };

  // Only a listening server prunes: a test or script that builds the app without serving it does not.
  fastify.addHook('onListen', async () => schedule(startDelayMs));
  // Before onClose disconnects the database: a run in progress stops after its current batch.
  fastify.addHook('preClose', async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  });
}

export default fp(prunePlugin);
