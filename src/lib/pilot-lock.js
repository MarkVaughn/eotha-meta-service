// Inside transaction `tx`: the per-player advisory lock, held until the transaction ends. Taking it again in the same
// transaction is harmless.
export const lockPilot = (tx, playerId) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${playerId}))`;
