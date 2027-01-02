// Where a pilot's ship is between sessions (eotha-contracts README, "Ship state and session resume"): the engine
// reports it, this service keeps the latest state per pilot and returns it, signed, at session admission.
import { sign } from 'node:crypto';
import { H3_PATTERN, UUID_PATTERN } from '../config/patterns.js';
import { raceClaimFrom, verifyRaceClaim } from './casino-record.js';
import { CasinoRefusal, recordCollectorVisit, settleRace } from './casino.js';
import { ShipResumeState, ShipStateReport } from './contracts/ship-state.js';
import { findDeparture, recordDeparture } from './departure.js';
import { trailClaimFrom, verifyTrailClaim } from './megastructure-claim.js';
import { applyTrailClaim } from './megastructure-trail.js';
import { lockActiveShip, lockPilot } from './ship.js';
import { recordRunStarts } from './shellworld.js';
import { undockReceiptNonceKey, verifyUndockReceipt } from './undock-receipt.js';

export const SHIP_RESUME_DOMAIN = Buffer.from('EOTHA_SHIP_RESUME_V1', 'ascii'); // 20 bytes

const MAX_INT64 = 2n ** 63n - 1n;
const MAX_JUMP_RETURNS = 2;
const H3 = new RegExp(H3_PATTERN);

const uuidFromBytes = (value) => {
  if (value?.length !== 16) return null;
  const hex = Buffer.from(value).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const inRange = (value, limit) => Number.isFinite(value) && Math.abs(value) <= limit;

// The `UndockReceipt` of a report in the form the relay route takes it, or null when no verifier could accept it.
export function receiptOf(wire) {
  const receipt = {
    pilotId: wire.pilotId,
    stationEntityId: uuidFromBytes(wire.stationEntityId),
    systemH3: wire.systemH3,
    dockedAtMs: Number(wire.dockedAtMs),
    undockedAtMs: Number(wire.undockedAtMs),
    nonce: Buffer.from(wire.nonce).toString('base64'),
    controllingFactionId: wire.controllingFactionId,
    signature: Buffer.from(wire.signature).toString('base64')
  };
  const usable = receipt.stationEntityId && H3.test(receipt.systemH3) && Number.isSafeInteger(receipt.dockedAtMs) && Number.isSafeInteger(receipt.undockedAtMs);
  return usable ? receipt : null;
}

// A report's `jump_returns_at_ms` as it is stored, or undefined for a list the contract does not allow: more than 2
// entries, not ascending, or above the signed 64-bit range.
export function jumpReturnsOf(wire) {
  if (wire.length > MAX_JUMP_RETURNS) return undefined;
  const times = wire.map((ms) => BigInt(ms));
  return times.every((ms, i) => ms <= MAX_INT64 && (i === 0 || ms >= times[i - 1])) ? times : undefined;
}

// The row a report's `state` is stored as, or null for a state that can never be accepted.
function rowOf(state) {
  const position = state?.position;
  if (!position || !inRange(position.latitude, 90) || !inRange(position.longitude, 180) || !Number.isFinite(position.headingDeg)) return null;
  const stateOrder = BigInt(state.stateOrder);
  if (stateOrder <= 0n || stateOrder > MAX_INT64) return null;
  const { docked } = state;
  let dock = { dockedStationId: null, dockedSystemH3: null, dockedAtMs: null };
  if (docked) {
    dock = { dockedStationId: uuidFromBytes(docked.stationEntityId), dockedSystemH3: docked.systemH3, dockedAtMs: BigInt(docked.dockedAtMs) };
    if (!dock.dockedStationId || !H3.test(dock.dockedSystemH3) || dock.dockedAtMs > MAX_INT64) return null;
  }
  // A malformed jump list does not reject the report, which would lose the position, the dock and the departure with
  // it. It is ignored: undefined leaves the stored times alone, so it cannot give a used jump back.
  const jumpReturnsAtMs = jumpReturnsOf(state.jumpReturnsAtMs);
  return { stateOrder, latitude: position.latitude, longitude: position.longitude, headingDeg: position.headingDeg, ...dock, jumpReturnsAtMs };
}

// Decodes a `ShipStateReport` body. Returns `{ report }`, or null for bytes that are not one.
export function decodeShipStateReport(body) {
  if (!Buffer.isBuffer(body)) return null;
  try {
    return { report: ShipStateReport.decode(body) };
  } catch {
    return null;
  }
}

// The trail claims, race ends and collector visit of a report (eotha-contracts 1.87.0) that this service can verify,
// and its shellworld run starts (1.88.0), which are not signed. One it cannot verify or did not issue is dropped
// without changing the report's status.
function casinoAndTrailRecords(report, claimKey) {
  const check = { pilotId: report.pilotId, publicKey: claimKey };
  const collectorAtMs = Number(report.casinoCollectorCameAtMs);
  return {
    trails: report.megastructureClaims.map(trailClaimFrom).filter((claim) => verifyTrailClaim(claim, check)),
    races: report.casinoRaceClaims.map(raceClaimFrom).filter((claim) => verifyRaceClaim(claim, check)),
    collectorAtMs: Number.isSafeInteger(collectorAtMs) && collectorAtMs > 0 ? collectorAtMs : null,
    runStarts: report.shellworldRunStarts
  };
}

// Inside the report's transaction: applies them, each once. A claim this service may not apply changes nothing.
async function applyRecords(tx, user, { trails, races, collectorAtMs, runStarts }, nowMs) {
  await recordRunStarts(tx, user.sub, runStarts, nowMs);
  for (const claim of trails) await applyTrailClaim(tx, user, claim);
  for (const claim of races) {
    try {
      await settleRace(tx, user.sub, claim);
    } catch (err) {
      // A refusal is thrown before anything is written, so the report's other records stand.
      if (!(err instanceof CasinoRefusal)) throw err;
    }
  }
  if (collectorAtMs !== null) await recordCollectorVisit(tx, user.sub, collectorAtMs);
}

// Applies one report under the pilot's lock, in one transaction: the departure of its `undock_receipt` once per nonce
// (however old: the relay's freshness window does not apply), its trail claims, race ends, collector visit and
// shellworld run starts, then the
// state, only if its `state_order` is above the stored one (the rest is applied either way). Returns 'applied', 'superseded', 'rejected' (it can never be accepted; nothing is committed) or
// 'retry' (no claim key to verify its receipt or claims with). Throws when nothing could be committed.
export async function applyShipStateReport(prisma, report, { claimKey, nowMs = Date.now() }) {
  const { pilotId, undockReceipt } = report;
  const row = rowOf(report.state);
  if (!row || !UUID_PATTERN.test(pilotId)) return 'rejected';
  let receipt = null;
  if (undockReceipt) {
    if (report.state.docked) return 'rejected';
    if (!claimKey) return 'retry';
    receipt = receiptOf(undockReceipt);
    if (!receipt || receipt.pilotId !== pilotId || !verifyUndockReceipt(receipt, claimKey)) return 'rejected';
  }
  const signed = report.megastructureClaims.length > 0 || report.casinoRaceClaims.length > 0;
  if (signed && !claimKey) return 'retry';
  const records = casinoAndTrailRecords(report, claimKey);
  const player = await prisma.player.findUnique({ where: { id: pilotId }, select: { callsign: true } });
  if (!player) return 'rejected';
  const user = { sub: pilotId, callsign: player.callsign };

  return prisma.$transaction(async (tx) => {
    if (receipt) {
      const ship = await lockActiveShip(tx, user);
      const nonce = undockReceiptNonceKey(receipt);
      if (!await findDeparture(tx, pilotId, nonce)) await recordDeparture(tx, ship, receipt, { nonce, nowMs });
    } else {
      // Routine position reports take the lock alone, not the whole ship.
      await lockPilot(tx, pilotId);
    }
    await applyRecords(tx, user, records, nowMs);
    const stored = await tx.pilotShipState.findUnique({ where: { playerId: pilotId }, select: { stateOrder: true } });
    if (stored && stored.stateOrder >= row.stateOrder) return 'superseded';
    await tx.pilotShipState.upsert({ where: { playerId: pilotId }, create: { playerId: pilotId, ...row }, update: row });
    return 'applied';
  });
}

// The encoded `ShipResumeState` of a stored row. `engines` is the restore countdown of a ship disabled in place after a
// combat defeat (enginesOfflineWindow, Unix ms); both 0, which the encoding omits, when its engines work. Only the used
// jumps that have not come back by `nowMs` are returned.
export function encodeResumeState(row, { pilotId, issuerKeyId }, engines = { startedAtMs: 0, untilMs: 0 }, nowMs = Date.now()) {
  return Buffer.from(ShipResumeState.encode(ShipResumeState.create({
    pilotId,
    issuerKeyId,
    enginesOfflineUntilMs: String(engines.untilMs),
    enginesOfflineStartedAtMs: String(engines.startedAtMs),
    state: {
      position: { latitude: row.latitude, longitude: row.longitude, speedMps: 0, headingDeg: row.headingDeg },
      stateOrder: row.stateOrder.toString(),
      docked: row.dockedStationId === null ? undefined : {
        stationEntityId: Buffer.from(row.dockedStationId.replaceAll('-', ''), 'hex'),
        systemH3: row.dockedSystemH3,
        dockedAtMs: row.dockedAtMs.toString()
      },
      jumpReturnsAtMs: row.jumpReturnsAtMs.filter((ms) => ms > BigInt(nowMs)).map(String)
    }
  })).finish());
}

// Ed25519 over the domain and the encoded bytes exactly as they are sent.
export const signResumeState = (resumeState, privateKey) => sign(null, Buffer.concat([SHIP_RESUME_DOMAIN, resumeState]), privateKey);
