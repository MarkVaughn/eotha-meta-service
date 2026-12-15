// What the docked services that change the stored hold share (src/routes/game/cargo.js and refine.js).
import { randomUUID } from 'node:crypto';
import { holdView } from './cargo.js';
import { dockedGateRefusal } from './docked-gate.js';
import { dockedReceiptRefusal } from './docked-receipt.js';
import { reissueToken, toLoadout } from './ship.js';

// The refusal proving `request` is not from a pilot docked and served, as `[status, body]`, or null. `missing` is the
// message answering a request with no receipt.
export async function dockedCargoRefusal(fastify, request, { missing, nowMs }) {
  const { dockedReceipt } = request.body;
  if (!dockedReceipt) return [403, { error: missing, code: 'docked_receipt_required' }];
  const refused = await dockedReceiptRefusal(dockedReceipt, { pilotId: request.user.sub, publicKey: fastify.claimKey.key, db: fastify.prisma, nowMs, log: request.log });
  if (refused) return [403, refused];
  return dockedGateRefusal(request, fastify.prisma, dockedReceipt, { nowMs });
}

// Inside the transaction holding the pilot's lock: `lots` becomes the hold in a new lease after `previous`, which fences
// the engine session of the old one, and the token carries it. Signed inside the transaction: if building the answer
// fails, everything done with it rolls back.
export async function releaseHold(fastify, tx, request, ship, previous, lots) {
  const lease = await tx.cargoLease.create({
    data: { id: randomUUID(), playerId: request.user.sub, generation: (previous?.generation ?? 0) + 1, lots }
  });
  const { ship_attributes: shipAttributes } = toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
  const token = await reissueToken(fastify, request, shipAttributes, ship.factions, { cargo: { lease_id: lease.id, lots: lease.lots } }, tx);
  return { cargo: holdView(lease), token };
}
