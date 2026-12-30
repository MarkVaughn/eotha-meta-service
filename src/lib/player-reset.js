import { lockPilot } from './pilot-lock.js';

// Deletes the pilot's account. Everything they own goes with the Player row through the foreign keys' cascades. Under the
// pilot's lock, so it waits for the pilot's writes in progress; a pilot already gone is left as it is.
export function deletePilot(prisma, playerId) {
  return prisma.$transaction(async (tx) => {
    await lockPilot(tx, playerId);
    await tx.player.deleteMany({ where: { id: playerId } });
  });
}
