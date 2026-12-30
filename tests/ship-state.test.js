import { test, describe, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addCrew, app, call, closeApp, internalRtseHeaders, json, keysDir, loginKey, newPilot, undockReceipt } from './helpers.js';
import { EnforcementProjection } from '../src/lib/contracts/penalty.js';
import {
  SessionAdmission,
  ShipResumeState,
  ShipStateReport,
  ShipStateReportAck,
  ShipStateReportStatus
} from '../src/lib/contracts/ship-state.js';
import { SHIP_RESUME_DOMAIN, encodeResumeState, receiptOf, signResumeState } from '../src/lib/ship-state.js';
import { verifyUndockReceipt } from '../src/lib/undock-receipt.js';
import { flakyDeparture } from '../src/lib/crew-docking.js';
import { UNDOCK_RECEIPT_TTL_MS } from '../src/config/docking.js';

before(async () => { await app.ready(); });
after(closeApp);

// eotha-contracts testdata/ship_state_vectors.json, vendored byte for byte.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/contracts/ship_state_vectors.json', import.meta.url), 'utf8'));
const hex = (value) => Buffer.from(value, 'hex');
const raw = (response) => response.rawPayload;
// The Ed25519 private key of a seed of 32 equal bytes, as the vectors' keys are.
const seedKey = (byte) =>
  createPrivateKey({ key: Buffer.concat([hex('302e020100300506032b657004220420'), Buffer.alloc(32, byte)]), format: 'der', type: 'pkcs8' });
const protobuf = { ...internalRtseHeaders, 'content-type': 'application/x-protobuf' };

const {
  SHIP_STATE_REPORT_STATUS_APPLIED: APPLIED,
  SHIP_STATE_REPORT_STATUS_SUPERSEDED: SUPERSEDED,
  SHIP_STATE_REPORT_STATUS_REJECTED: REJECTED
} = ShipStateReportStatus;

const post = (payload, headers = protobuf) => app.inject({ method: 'POST', url: '/internal/v1/rtse/ship-state', headers, payload });

async function report(message) {
  const response = await post(Buffer.from(ShipStateReport.encode(ShipStateReport.create(message)).finish()));
  assert.equal(response.statusCode, 200, response.body);
  return ShipStateReportAck.decode(raw(response));
}

async function admissionOf(pilotId) {
  const response = await app.inject({ method: 'GET', url: `/internal/v1/rtse/players/${pilotId}/admission`, headers: internalRtseHeaders });
  assert.equal(response.statusCode, 200, response.body);
  const admission = SessionAdmission.decode(raw(response));
  return { ...admission, resume: admission.resumeState.length ? ShipResumeState.decode(admission.resumeState) : null };
}

const uuidBytes = (value) => Buffer.from(value.replaceAll('-', ''), 'hex');
const position = { latitude: 37.7749, longitude: -122.4194, speedMps: 0, headingDeg: 90 };
const dockedAt = (stationId, dockedAtMs = Date.now() - 30_000) =>
  ({ stationEntityId: uuidBytes(stationId), systemH3: '8828308281fffff', dockedAtMs: String(dockedAtMs) });
const shipState = (stateOrder, extra = {}) => ({ position, stateOrder: String(stateOrder), ...extra });

// The protobuf form of a helpers.js undockReceipt.
const wireReceipt = (receipt) => ({
  pilotId: receipt.pilotId,
  stationEntityId: uuidBytes(receipt.stationEntityId),
  systemH3: receipt.systemH3,
  dockedAtMs: String(receipt.dockedAtMs),
  undockedAtMs: String(receipt.undockedAtMs),
  nonce: Buffer.from(receipt.nonce, 'base64'),
  controllingFactionId: receipt.controllingFactionId,
  signature: Buffer.from(receipt.signature, 'base64')
});

const departures = (pilot) => app.prisma.undockRecord.count({ where: { playerId: pilot.id } });

describe('ship state contract vectors', () => {
  test('the resume state and its signature are the contract bytes', () => {
    const [vector] = fixture.admission_vectors;
    const { state } = ShipStateReport.decode(hex(fixture.report_vectors[0].wire_hex));
    const row = {
      stateOrder: BigInt(state.stateOrder),
      latitude: state.position.latitude,
      longitude: state.position.longitude,
      headingDeg: state.position.headingDeg,
      dockedStationId: state.docked.stationEntityId.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'),
      dockedSystemH3: state.docked.systemH3,
      dockedAtMs: BigInt(state.docked.dockedAtMs),
      jumpReturnsAtMs: []
    };
    const encoded = encodeResumeState(row, { pilotId: fixture.pilot_id, issuerKeyId: fixture.resume_issuer.issuer_key_id });
    // ts-proto writes an empty jump_returns_at_ms as a zero-length field, which the vectors leave out (the contract
    // allows this one difference), so both sides are compared as ts-proto writes them.
    const contract = ShipResumeState.encode(ShipResumeState.decode(hex(vector.resume_state_hex))).finish();
    assert.equal(encoded.toString('hex'), Buffer.from(contract).toString('hex'));
    // The vectors' resume key is seed 9.
    assert.equal(signResumeState(hex(vector.resume_state_hex), seedKey(9)).toString('hex'), vector.resume_signature_hex);
  });

  test("a report's undock receipt verifies under the claim key", () => {
    const receipts = fixture.report_vectors.map((vector) => ShipStateReport.decode(hex(vector.wire_hex)).undockReceipt).filter(Boolean);
    assert.equal(receipts.length, 1);
    // The vectors' claim key is seed 7.
    assert.equal(verifyUndockReceipt(receiptOf(receipts[0]), createPublicKey(seedKey(7))), true);
  });

  test('every report vector decodes and, naming no pilot of this service, is rejected', async () => {
    for (const vector of fixture.report_vectors) {
      const response = await post(hex(vector.wire_hex));
      assert.equal(response.statusCode, 200, response.body);
      const ack = ShipStateReportAck.decode(raw(response));
      assert.deepEqual([ack.pilotId, ack.stateOrder, ack.status], [fixture.pilot_id, vector.state_order, REJECTED], vector.name);
    }
  });
});

describe('POST /internal/v1/rtse/ship-state and session admission', () => {
  test('a pilot with no report is admitted with the projection and no resume state', async () => {
    const pilot = await newPilot('Fresh');
    const admission = await admissionOf(pilot.id);
    assert.equal(admission.projection.pilotId, pilot.id);
    assert.equal(admission.projection.signature.length, 64);
    assert.equal(admission.resumeState.length, 0);
    assert.equal(admission.resumeSignature.length, 0);
  });

  test('stores the latest state and returns it signed, leaving authority alone', async () => {
    const pilot = await newPilot('Moored');
    const station = randomUUID();
    const docked = dockedAt(station);
    const ack = await report({ pilotId: pilot.id, state: shipState(1000, { docked }) });
    assert.deepEqual([ack.pilotId, ack.stateOrder, ack.status, ack.retryAfterMs], [pilot.id, '1000', APPLIED, '0']);

    const admission = await admissionOf(pilot.id);
    assert.equal(admission.resume.pilotId, pilot.id);
    assert.equal(admission.resume.issuerKeyId, admission.projection.issuerKeyId);
    assert.deepEqual(admission.resume.state, ShipStateReport.decode(
      Buffer.from(ShipStateReport.encode(ShipStateReport.create({ state: shipState(1000, { docked }) })).finish())
    ).state);
    const publicKey = createPublicKey(readFileSync(join(keysDir, 'public.pem')));
    assert.equal(verify(null, Buffer.concat([SHIP_RESUME_DOMAIN, admission.resumeState]), publicKey, admission.resumeSignature), true);
    const authority = await app.inject({ method: 'GET', url: `/internal/v1/rtse/players/${pilot.id}/authority`, headers: internalRtseHeaders });
    assert.equal(admission.projection.authorityRevision, EnforcementProjection.decode(raw(authority)).authorityRevision);
    assert.equal((await app.prisma.player.findUnique({ where: { id: pilot.id } })).authorityRevision, 0n);
  });

  test('a repeated or overtaken report is superseded; a newer one replaces the state whole', async () => {
    const pilot = await newPilot('Order');
    const docked = dockedAt(randomUUID());
    assert.equal((await report({ pilotId: pilot.id, state: shipState(2000, { docked }) })).status, APPLIED);
    for (const order of [2000, 1999]) {
      assert.equal((await report({ pilotId: pilot.id, state: shipState(order) })).status, SUPERSEDED);
    }
    assert.notEqual((await admissionOf(pilot.id)).resume.state.docked, undefined);

    const moved = { latitude: -33.86, longitude: 151.2, speedMps: 40, headingDeg: 12.5 };
    assert.equal((await report({ pilotId: pilot.id, state: { position: moved, stateOrder: '2001' } })).status, APPLIED);
    const { state } = (await admissionOf(pilot.id)).resume;
    assert.equal(state.docked, undefined);
    assert.deepEqual(state.position, { ...moved, speedMps: 0 });
    assert.equal(state.stateOrder, '2001');
  });

  const jumpsOf = async (pilot) => (await admissionOf(pilot.id)).resume.state.jumpReturnsAtMs;
  const hoursFromNow = (hours) => String(Date.now() + hours * 3_600_000);

  test('keeps used jumps with the state, returns those still to come back, and a newer report replaces them', async () => {
    const pilot = await newPilot('Jumper');
    const returns = [hoursFromNow(1), hoursFromNow(12)];
    assert.equal((await report({ pilotId: pilot.id, state: shipState(1, { jumpReturnsAtMs: returns }) })).status, APPLIED);
    assert.deepEqual(await jumpsOf(pilot), returns);

    assert.equal((await report({ pilotId: pilot.id, state: shipState(2, { jumpReturnsAtMs: [hoursFromNow(-1), returns[1]] }) })).status, APPLIED);
    assert.deepEqual(await jumpsOf(pilot), [returns[1]]);

    assert.equal((await report({ pilotId: pilot.id, state: shipState(3) })).status, APPLIED);
    assert.deepEqual(await jumpsOf(pilot), []);
  });

  test('ignores a jump list the contract does not allow and applies the rest of the report', async () => {
    const pilot = await newPilot('Garbled');
    const returns = [hoursFromNow(2)];
    assert.equal((await report({ pilotId: pilot.id, state: shipState(1, { jumpReturnsAtMs: returns }) })).status, APPLIED);

    const bad = {
      'three entries': [hoursFromNow(1), hoursFromNow(2), hoursFromNow(3)],
      descending: [hoursFromNow(3), hoursFromNow(1)],
      'out of range': [String(2n ** 63n)]
    };
    let order = 1;
    for (const [name, jumpReturnsAtMs] of Object.entries(bad)) {
      order += 1;
      assert.equal((await report({ pilotId: pilot.id, state: shipState(order, { jumpReturnsAtMs }) })).status, APPLIED, name);
      const { state } = (await admissionOf(pilot.id)).resume;
      assert.deepEqual([state.stateOrder, state.jumpReturnsAtMs], [String(order), returns], name);
    }

    const fresh = await newPilot('GarbledFirst');
    assert.equal((await report({ pilotId: fresh.id, state: shipState(1, { jumpReturnsAtMs: bad.descending }) })).status, APPLIED);
    assert.deepEqual(await jumpsOf(fresh), []);
  });

  test('a reset pilot loses the used jumps with the stored state', async () => {
    const pilot = await newPilot('Wiped');
    assert.equal((await report({ pilotId: pilot.id, state: shipState(1, { jumpReturnsAtMs: [hoursFromNow(12)] }) })).status, APPLIED);
    assert.equal((await call(pilot, 'POST', '/auth/player/reset')).statusCode, 200);
    assert.equal(await app.prisma.pilotShipState.count({ where: { playerId: pilot.id } }), 0);
  });

  test('rejects a report that can never be accepted and commits nothing', async () => {
    const pilot = await newPilot('Reject');
    const docked = dockedAt(randomUUID());
    const receipt = wireReceipt(undockReceipt(pilot));
    const bad = {
      'unknown pilot': { pilotId: randomUUID(), state: shipState(1) },
      'no state': { pilotId: pilot.id },
      'no position': { pilotId: pilot.id, state: { stateOrder: '1' } },
      latitude: { pilotId: pilot.id, state: { position: { ...position, latitude: 90.5 }, stateOrder: '1' } },
      longitude: { pilotId: pilot.id, state: { position: { ...position, longitude: Number.NaN }, stateOrder: '1' } },
      'zero order': { pilotId: pilot.id, state: shipState(0) },
      'short station id': { pilotId: pilot.id, state: shipState(1, { docked: { ...docked, stationEntityId: Buffer.alloc(15) } }) },
      'docked with a receipt': { pilotId: pilot.id, state: shipState(1, { docked }), undockReceipt: receipt },
      'forged receipt': { pilotId: pilot.id, state: shipState(1), undockReceipt: wireReceipt(undockReceipt(pilot, {}, loginKey)) },
      "another pilot's receipt": { pilotId: pilot.id, state: shipState(1), undockReceipt: wireReceipt(undockReceipt(randomUUID())) }
    };
    for (const [name, message] of Object.entries(bad)) {
      assert.equal((await report(message)).status, REJECTED, name);
    }
    const garbage = await post(Buffer.from([0xff, 0xff, 0xff]));
    assert.equal(ShipStateReportAck.decode(raw(garbage)).status, REJECTED);
    assert.equal((await admissionOf(pilot.id)).resume, null);
    assert.equal(await departures(pilot), 0);
  });

  test('applies the departure of a delayed receipt once, whichever path brings it', async () => {
    const pilot = await newPilot('Leaver');
    await addCrew(pilot);
    const undockedAtMs = Date.now() - UNDOCK_RECEIPT_TTL_MS - 60_000;
    const receipt = undockReceipt(pilot, { dockedAtMs: undockedAtMs - 60_000, undockedAtMs });
    const message = { pilotId: pilot.id, state: shipState(5000), undockReceipt: wireReceipt(receipt) };

    assert.equal((await report(message)).status, APPLIED);
    assert.equal(await departures(pilot), 1);
    const ship = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
    assert.equal(ship.lastCrewUndockedAtMs, BigInt(undockedAtMs));

    assert.equal((await report(message)).status, SUPERSEDED);
    const relay = await call(pilot, 'POST', '/game/ship/undock', { undockReceipt: receipt });
    assert.equal(relay.statusCode, 200, relay.body);
    assert.equal(json(relay).replayed, true);
    assert.equal(await departures(pilot), 1);
  });

  for (const [name, ageMs, late] of [['a late', UNDOCK_RECEIPT_TTL_MS + 60_000, true], ['a fresh', 2_000, false]]) {
    test(`${name} reported receipt ${late ? 'skips' : 'applies'} the FLAKY roll and the sighting`, async () => {
      const pilot = await newPilot('Roll');
      const station = randomUUID();
      const undockedAtMs = Date.now() - ageMs;
      let id;
      do { id = randomUUID(); } while (!flakyDeparture({ id, quirkId: 'Q12', morale: 70 }, station, undockedAtMs));
      await addCrew(pilot, { id, quirkId: 'Q12', morale: 70 });
      const receipt = undockReceipt(pilot, { stationEntityId: station, dockedAtMs: undockedAtMs - 60_000, undockedAtMs });

      assert.equal((await report({ pilotId: pilot.id, state: shipState(1), undockReceipt: wireReceipt(receipt) })).status, APPLIED);
      const record = await app.prisma.undockRecord.findFirst({ where: { playerId: pilot.id } });
      assert.deepEqual(record.departedCrewIds, late ? [] : [id]);
      assert.equal(await app.prisma.crewMember.count({ where: { id } }), late ? 1 : 0);
      assert.equal(await app.prisma.stationSightingRecord.count({ where: { stationEntityId: station } }), late ? 0 : 1);
      await app.prisma.stationSightingRecord.deleteMany({ where: { stationEntityId: station } });
    });
  }

  test('a receipt in a superseded report still departs, and the relay never changes the stored state', async () => {
    const pilot = await newPilot('Late');
    const docked = dockedAt(randomUUID());
    assert.equal((await report({ pilotId: pilot.id, state: shipState(9000, { docked }) })).status, APPLIED);
    const late = { pilotId: pilot.id, state: shipState(8000), undockReceipt: wireReceipt(undockReceipt(pilot)) };
    assert.equal((await report(late)).status, SUPERSEDED);
    assert.equal(await departures(pilot), 1);

    const relayed = undockReceipt(pilot, { nonce: randomBytes(16).toString('base64') });
    assert.equal((await call(pilot, 'POST', '/game/ship/undock', { undockReceipt: relayed })).statusCode, 200);
    // Relayed first, reported second: one record for the nonce.
    assert.equal((await report({ pilotId: pilot.id, state: shipState(8500), undockReceipt: wireReceipt(relayed) })).status, SUPERSEDED);
    assert.equal(await departures(pilot), 2);
    const { state } = (await admissionOf(pilot.id)).resume;
    assert.equal(state.stateOrder, '9000');
    assert.notEqual(state.docked, undefined);
  });

  test('only the engine workload reaches either route, and an unknown pilot has no admission', async () => {
    const pilot = await newPilot('Outsider');
    for (const headers of [{}, pilot.headers]) {
      assert.equal((await post(Buffer.alloc(0), { ...headers, 'content-type': 'application/x-protobuf' })).statusCode, 401);
      assert.equal((await app.inject({ method: 'GET', url: `/internal/v1/rtse/players/${pilot.id}/admission`, headers })).statusCode, 401);
    }
    for (const id of [randomUUID(), 'pilot-1']) {
      const response = await app.inject({ method: 'GET', url: `/internal/v1/rtse/players/${id}/admission`, headers: internalRtseHeaders });
      assert.equal(response.statusCode, 404, response.body);
    }
  });
});
