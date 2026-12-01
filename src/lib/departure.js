// The departure effects of an engine-signed `UndockReceipt`, shared by the client's relay (POST /game/ship/undock)
// and the engine's own ship state report, so whichever arrives first applies them and the other finds the record.
import { UNDOCK_RECEIPT_TTL_MS } from '../config/docking.js';
import { recordFlakyDeparture } from './crew-docking.js';
import { logDeparture } from './sightings.js';

// The record of an applied receipt, or null. `nonce` is undockReceiptNonceKey's.
export const findDeparture = (tx, playerId, nonce) =>
  tx.undockRecord.findUnique({ where: { playerId_nonce: { playerId, nonce } } });

// Inside transaction `tx`, with `ship` from lockActiveShip (whose pilot lock serialises this with findDeparture): applies
// a verified receipt that has no record yet. It rolls the FLAKY departure, moves the crew's flight clock, records the
// receipt and logs the sighting. A receipt older than UNDOCK_RECEIPT_TTL_MS skips the roll and the sighting, as the ship
// may no longer be as it left. Returns `{ ship, departed }`, the ship without the departed crew.
export async function recordDeparture(tx, ship, receipt, { nonce, nowMs }) {
  const { playerId } = ship;
  const late = nowMs - receipt.undockedAtMs > UNDOCK_RECEIPT_TTL_MS;
  const flaky = late
    ? { ship, departed: [] }
    : await recordFlakyDeparture(tx, ship, { dockedEntityId: receipt.stationEntityId }, receipt.undockedAtMs);
  const undockedAt = BigInt(receipt.undockedAtMs);
  // Flight runs from the latest cast-off; a receipt applied out of order never moves it back.
  const latest = ship.lastCrewUndockedAtMs != null && ship.lastCrewUndockedAtMs > undockedAt ? ship.lastCrewUndockedAtMs : undockedAt;
  await tx.spaceship.update({ where: { id: ship.id }, data: { lastCrewUndockedAtMs: latest } });
  await tx.undockRecord.create({
    data: {
      playerId,
      stationId: receipt.stationEntityId,
      systemH3: receipt.systemH3,
      controllingFactionId: receipt.controllingFactionId,
      dockedAtMs: BigInt(receipt.dockedAtMs),
      undockedAtMs: undockedAt,
      nonce,
      departedCrewIds: flaky.departed
    }
  });
  // The dock's sighting log, a ring buffer other pilots' Station Intel reads; a replay never reaches it.
  if (!late) await logDeparture(tx, { ship: flaky.ship, stationId: receipt.stationEntityId, undockedAtMs: receipt.undockedAtMs, nowMs });
  return { ship: flaky.ship, departed: flaky.departed };
}
