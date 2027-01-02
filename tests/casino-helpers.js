// Test doubles for the megastructure and casino records (eotha-contracts 1.87.0), their signed bytes assembled here rather
// than with src/lib/megastructure-claim.js, casino-record.js and hail-receipt.js.
import { randomBytes, randomUUID, sign } from 'node:crypto';
import { call, dockedReceipt, rtseKey } from './helpers.js';

export const CASINO_KIND = 6;
export const REGION = '85283083fffffff';
export const CELL = '86283082fffffff';
export const SYSTEM = '88283082a9fffff';

const u32 = (value) => {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value);
  return buf;
};
const u64 = (value) => {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
};
const f64 = (value) => {
  const buf = Buffer.alloc(8);
  buf.writeDoubleLE(value);
  return buf;
};
const str = (value) => Buffer.concat([u32(Buffer.byteLength(value)), Buffer.from(value, 'utf8')]);
const uuid = (value) => Buffer.from(value.replaceAll('-', ''), 'hex');

/** A trail claim as a client relays it. `event`: 1 rumour, 2 evidence, 3 no evidence, 4 bearing, 5 located, 6 arrived. */
export function trailClaim(pilot, event, overrides = {}, signer = rtseKey) {
  const bearing = event === 4 || event === 5;
  const claim = {
    pilotId: pilot.id,
    kind: 1,
    regionH3: REGION,
    event,
    sourceRef: event === 6 ? '' : `source-${randomUUID()}`,
    cellH3: event === 2 || bearing ? CELL : '',
    systemH3: event === 5 || event === 6 ? SYSTEM : '',
    bearingSystemH3: bearing ? '8828308281fffff' : '',
    bearingLatitude: bearing ? 37.78125 : 0,
    bearingLongitude: bearing ? -122.40625 : 0,
    bearingDeg: bearing ? 72.5 : 0,
    evidenceChancePct: event === 1 ? 25 : 0,
    evidenceGuaranteedTry: event === 1 ? 4 : 0,
    issuedAtMs: Date.now(),
    ...overrides
  };
  const payload = Buffer.concat([
    Buffer.from('EOTHA_MEGASTRUCTURE_TRAIL_V1', 'ascii'),
    str(claim.pilotId), u32(claim.kind), str(claim.regionH3), u32(claim.event), str(claim.sourceRef), str(claim.cellH3),
    str(claim.systemH3), str(claim.bearingSystemH3), f64(claim.bearingLatitude), f64(claim.bearingLongitude),
    f64(claim.bearingDeg), u32(claim.evidenceChancePct), u32(claim.evidenceGuaranteedTry), u64(claim.issuedAtMs),
    ...(claim.text ? [str(claim.text)] : [])
  ]);
  return { ...claim, signature: sign(null, payload, signer).toString('base64') };
}

/** The engine's end of a run, as a client relays it. `outcome`: 1 won, 2 too slow, 3 missed gate, 4 left system, 5 abandoned. */
export function raceClaim(pilot, ticket, outcome = 1, overrides = {}, signer = rtseKey) {
  const claim = {
    pilotId: pilot.id,
    ticketNonce: ticket.nonce,
    stationEntityId: ticket.station_entity_id,
    outcome,
    elapsedMs: 71_250,
    finishedAtMs: Date.now(),
    ...overrides
  };
  const payload = Buffer.concat([
    Buffer.from('EOTHA_CASINO_RACE_V1', 'ascii'),
    str(claim.pilotId), Buffer.from(claim.ticketNonce, 'base64'), uuid(claim.stationEntityId), u32(claim.outcome),
    u64(claim.elapsedMs), u64(claim.finishedAtMs)
  ]);
  return { ...claim, signature: sign(null, payload, signer).toString('base64') };
}

/** A casino's hail receipt: a hail receipt with the signed dockable kind at its end. Intent 5 berth, 8 repay the loan. */
export function casinoHail(pilot, overrides = {}, signer = rtseKey) {
  const receipt = {
    pilotId: pilot.id,
    stationEntityId: randomUUID(),
    systemH3: '8828308281fffff',
    controllingFactionId: '',
    hailIntent: 5,
    issuedAtMs: Date.now(),
    nonce: randomBytes(16).toString('base64'),
    dockableKind: CASINO_KIND,
    ...overrides
  };
  const payload = Buffer.concat([
    Buffer.from('EOTHA_HAIL_RECEIPT_V1', 'ascii'),
    str(receipt.pilotId), uuid(receipt.stationEntityId), str(receipt.systemH3), str(receipt.controllingFactionId),
    u32(receipt.hailIntent), u64(receipt.issuedAtMs), Buffer.from(receipt.nonce, 'base64'), u32(receipt.dockableKind)
  ]);
  return { ...receipt, signature: sign(null, payload, signer).toString('base64') };
}

/** A docked receipt of the casino `stationId` for a docking completing now, stocking what its workshop sells. */
export function casinoReceipt(pilot, stationId, overrides = {}) {
  const nowMs = Date.now();
  return dockedReceipt(pilot, {
    dockedEntityId: stationId,
    dockableKind: CASINO_KIND,
    dockedAtMs: nowMs,
    issuedAtMs: nowMs,
    // ENGINES (9) and LIFE_SUPPORT (10) at tier 5, Artisan (3) alone.
    outfittingStock: [{ componentType: 9, maxTier: 5 }, { componentType: 10, maxTier: 5 }],
    stockedQualityMask: 1 << 3,
    ...overrides
  });
}

export const buyCasinoBerth = (pilot, stationId, overrides = {}) =>
  call(pilot, 'POST', '/game/dock/berth', { hailReceipt: casinoHail(pilot, { stationEntityId: stationId, ...overrides }) });
