import { lockPilot } from './pilot-lock.js';

// Deletes the pilot's account. Everything they own goes with the Player row through the foreign keys' cascades. Under the
// pilot's lock, so it waits for the pilot's writes in progress; a pilot already gone is left as it is.
export function deletePilot(prisma, playerId) {
  return prisma.$transaction(async (tx) => {
    await lockPilot(tx, playerId);
    await tx.player.deleteMany({ where: { id: playerId } });
  });
}

// Whether a request that failed did so because its pilot was deleted under it. Never throws: when the database cannot
// say, the failure stands as it was.
export async function pilotIsGone(prisma, playerId) {
  try {
    return await prisma.player.count({ where: { id: playerId } }) === 0;
  } catch {
    return false;
  }
}
