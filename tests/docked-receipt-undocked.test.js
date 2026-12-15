// A docked receipt stops working once the undock of its docking is applied, inside its 5 minute lifetime.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { app, call, closeApp, dockedReceipt, internalRtseHeaders, json, newPilot, setCredits, undockReceipt } from './helpers.js';
import { ShipStateReport, ShipStateReportAck, ShipStateReportStatus } from '../src/lib/contracts/ship-state.js';

before(async () => { await app.ready(); });
after(closeApp);

// A pilot docked at `station`, with the receipt of that docking and the engine's receipt of casting off from it.
async function docked(prefix) {
  const pilot = await newPilot(prefix);
  await setCredits(pilot, 100_000);
  const station = randomUUID();
  const dockedAtMs = Date.now() - 30_000;
  return {
    pilot,
    station,
    dockedAtMs,
    receipt: dockedReceipt(pilot, { dockedEntityId: station, dockedAtMs }),
    castOff: undockReceipt(pilot, { stationEntityId: station, dockedAtMs })
  };
}

const relay = async (pilot, castOff) => {
  const res = await call(pilot, 'POST', '/game/ship/undock', { undockReceipt: castOff });
  assert.equal(res.statusCode, 200, res.body);
};

const uuidBytes = (value) => Buffer.from(value.replaceAll('-', ''), 'hex');

// The same cast-off as the engine reports it, with no client relaying anything.
async function engineReport(pilot, castOff) {
  const message = ShipStateReport.create({
    pilotId: pilot.id,
    state: { position: { latitude: 37.7749, longitude: -122.4194, speedMps: 0, headingDeg: 90 }, stateOrder: '1' },
    undockReceipt: {
      ...castOff,
      stationEntityId: uuidBytes(castOff.stationEntityId),
      dockedAtMs: String(castOff.dockedAtMs),
      undockedAtMs: String(castOff.undockedAtMs),
      nonce: Buffer.from(castOff.nonce, 'base64'),
      signature: Buffer.from(castOff.signature, 'base64')
    }
  });
  const res = await app.inject({
    method: 'POST',
    url: '/internal/v1/rtse/ship-state',
    headers: { ...internalRtseHeaders, 'content-type': 'application/x-protobuf' },
    payload: Buffer.from(ShipStateReport.encode(message).finish())
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(ShipStateReportAck.decode(res.rawPayload).status, ShipStateReportStatus.SHIP_STATE_REPORT_STATUS_APPLIED);
}

const upgrade = (pilot, receipt) => call(pilot, 'POST', '/ship/upgrade', { componentType: 'HULL', targetTier: 2, dockedReceipt: receipt });
const repair = (pilot, receipt) => call(pilot, 'POST', '/ship/repair', { dockedReceipt: receipt });
const board = (pilot, receipt) => call(pilot, 'POST', '/game/crew/board', { dockedReceipt: receipt });
const hire = (pilot, receipt, candidateId) => call(pilot, 'POST', '/game/crew/hire', { candidateId, dockedReceipt: receipt });

const refusedAs = (res, code) => {
  assert.equal(res.statusCode, 403, res.body);
  assert.equal(json(res).code, code, res.body);
};

for (const [via, depart] of [['the client relay', relay], ["the engine's ship state report", engineReport]]) {
  test(`upgrade, repair and hire refuse a docked receipt once ${via} applies the undock`, async () => {
    const { pilot, receipt, castOff } = await docked('Departed');
    const listed = await board(pilot, receipt);
    assert.equal(listed.statusCode, 200, listed.body);
    const [candidate] = json(listed).candidates;

    await depart(pilot, castOff);
    const credits = async () => (await app.prisma.player.findUnique({ where: { id: pilot.id } })).credits;
    const before = await credits();

    refusedAs(await upgrade(pilot, receipt), 'docked_receipt_expired');
    refusedAs(await repair(pilot, receipt), 'docked_receipt_expired');
    // Crew routes answer an expired receipt as a missing one, with the code in `error`.
    for (const res of [await board(pilot, receipt), await hire(pilot, receipt, candidate.candidateId)]) {
      assert.equal(res.statusCode, 403, res.body);
      assert.equal(json(res).error, 'docked_receipt_required', res.body);
    }
    assert.equal(await credits(), before);
    assert.equal(await app.prisma.crewMember.count({ where: { playerId: pilot.id } }), 0);
  });
}

test('docking again at the same station gives a receipt that works, and the old one stays dead', async () => {
  const { pilot, station, receipt, castOff } = await docked('Redock');
  await relay(pilot, castOff);
  const redocked = dockedReceipt(pilot, { dockedEntityId: station, dockedAtMs: Date.now() - 1_000 });
  const res = await upgrade(pilot, redocked);
  assert.equal(res.statusCode, 200, res.body);
  refusedAs(await repair(pilot, receipt), 'docked_receipt_expired');
});

test("an earlier docking's undock arriving late, or another pilot's, leaves the current receipt working", async () => {
  const { pilot, station, dockedAtMs, receipt } = await docked('Still');
  await relay(pilot, undockReceipt(pilot, { stationEntityId: station, dockedAtMs: dockedAtMs - 120_000, undockedAtMs: dockedAtMs - 60_000 }));
  const other = await newPilot('Neighbour');
  await relay(other, undockReceipt(other, { stationEntityId: station, dockedAtMs }));
  const res = await upgrade(pilot, receipt);
  assert.equal(res.statusCode, 200, res.body);
});
