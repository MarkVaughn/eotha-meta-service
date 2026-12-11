// Under Docker's default 10 s stop timeout (Kubernetes allows 30 s), so the process exits itself before it is killed.
export const SHUTDOWN_TIMEOUT_MS = 8_000;

/**
 * Stops cleanly on SIGTERM or SIGINT: no new connections, requests in flight are answered, then `fastify.close()` runs
 * the onClose hooks (which close the database pool) and the process exits 0. Requests still running after `timeoutMs`
 * are cut off and it exits 1; their transactions roll back.
 */
export function stopOnSignals(fastify, { timeoutMs = SHUTDOWN_TIMEOUT_MS } = {}) {
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    fastify.log.info(`${signal} received: finishing requests in flight, then stopping.`);
    setTimeout(() => {
      fastify.log.error(`Requests still running after ${timeoutMs} ms; exiting anyway.`);
      process.exit(1);
    }, timeoutMs).unref();
    // close() only drops the connections idle right now; a kept-alive one that finishes its request later would
    // otherwise hold the server open until its keep-alive timeout.
    const dropIdle = setInterval(() => fastify.server.closeIdleConnections(), 100);
    try {
      await fastify.close();
      process.exit(0);
    } catch (err) {
      fastify.log.error(err, 'Shutdown failed.');
      process.exit(1);
    } finally {
      clearInterval(dropIdle);
    }
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => stop(signal));
}
