// Crew held by customs are not aboard: dockings, the inn, an abandoned mission, a mid-mission departure and the
// FLAKY undock roll leave them as they are until the hold ends.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addCrew, app, call, closeApp, credits, dockedReceipt, json, newPilot, receiptAtOrigin, setCredits, signedOffer, undockReceipt } from './helpers.js';
import { SHORE_LEAVE_COOLDOWN_MS } from '../src/config/crew.js';
import { flakyDeparture } from '../src/lib/crew-docking.js';
import { DockClass } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';

before(async () => { await app.ready(); });
after(closeApp);

const MIN = 60_000;
const [NEUTRAL, PERFECTIONIST] = ['Q08', 'Q15'];
const row = (member) => app.prisma.crewMember.findUnique({ where: { id: member.id } });
const update = (member, data) => app.prisma.crewMember.update({ where: { id: member.id }, data });
const hold = (member, morale) => update(member, { morale, detainedUntil: new Date(Date.now() + 60 * MIN) });
const shore = async (pilot, receipt) => {
  const res = await call(pilot, 'POST', '/game/crew/shore-leave', { dockedReceipt: receipt });
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
};
const at = (pilot, dockedAtMs, overrides = {}) => dockedReceipt(pilot, { dockedAtMs, ...overrides });
const ids = (entries) => entries.map((entry) => entry.crewId);

// A pilot with a Pilot who stays aboard and a Doctor customs are about to hold.
async function pair(overrides = {}) {
  const pilot = await newPilot('Held');
  const aboard = await addCrew(pilot, { crewClass: 'PILOT', quirkId: NEUTRAL, ...overrides });
  const held = await addCrew(pilot, { crewClass: 'DOCTOR', quirkId: NEUTRAL, ...overrides });
  await setCredits(pilot, 1000);
  return { pilot, aboard, held };
}

describe('a docking while customs hold a member', () => {
  test('gives them no flight fatigue, stipend or shore leave', async () => {
    const { pilot, aboard, held } = await pair();
    const end = Date.now() - 2000;
    await shore(pilot, at(pilot, end - 75 * MIN));
    await update(aboard, { morale: 70 });
    await hold(held, 70);

    const body = await shore(pilot, at(pilot, end));
    assert.deepEqual(ids(body.docking.effects), [aboard.id]);
    assert.deepEqual([body.docking.effects[0].fatigueIntervals, body.docking.effects[0].stipendCredits], [2, 40]);
    assert.equal((await row(aboard)).morale, 75);
    const kept = await row(held);
    assert.deepEqual([kept.morale, kept.pendingStipendCredits, kept.unpaidArrearsCredits], [70, 0, 0]);
    assert.equal(await credits(pilot), 960);
  });

  test('keeps a pending stipend until the first docking after release, which charges only later flight', async () => {
    const { pilot, aboard, held } = await pair();
    const end = Date.now() - 2000;
    await shore(pilot, at(pilot, end - 105 * MIN));
    await update(aboard, { morale: 70 });
    await hold(held, 70);
    await update(held, { pendingStipendCredits: 40 });

    // An outpost leave leaves half of the 75 minutes counted, so catch-up fatigue would show.
    await shore(pilot, at(pilot, end - 30 * MIN, { dockClass: DockClass.DOCK_CLASS_MOON_OUTPOST }));
    let kept = await row(held);
    assert.deepEqual([kept.morale, kept.pendingStipendCredits], [70, 40]);
    assert.equal((await row(aboard)).morale, 65);
    assert.equal(await credits(pilot), 960);

    await update(held, { detainedUntil: new Date(Date.now() - 1000) });
    const body = await shore(pilot, at(pilot, end));
    const released = body.docking.effects.find((effect) => effect.crewId === held.id);
    assert.deepEqual([released.fatigueIntervals, released.stipendCredits, released.stipendPaid], [1, 40, true]);
    kept = await row(held);
    assert.deepEqual([kept.morale, kept.pendingStipendCredits], [80, 0]);
    assert.equal((await row(aboard)).morale, 75);
    assert.equal(await credits(pilot), 920);
  });

  test('neither resigns nor removes a member at zero morale', async () => {
    const { pilot, aboard, held } = await pair();
    const end = Date.now() - 2000;
    await shore(pilot, at(pilot, end - 10 * MIN));
    await update(aboard, { morale: 0 });
    await hold(held, 0);

    const receipt = at(pilot, end);
    const body = await shore(pilot, receipt);
    assert.deepEqual(body.docking.departed, [aboard.id]);
    assert.equal(await row(aboard), null);
    assert.notEqual(await row(held), null);
    assert.deepEqual((await shore(pilot, receipt)).docking,
      { applied: false, nextLeaveAtMs: receipt.dockedAtMs + SHORE_LEAVE_COOLDOWN_MS, leaveRefused: 'same_docking' });
  });

  test('the inn and the free leave before it lift only the member aboard', async () => {
    const { pilot, aboard, held } = await pair({ morale: 40 });
    await hold(held, 40);
    const res = await call(pilot, 'POST', '/game/captain/rest', { dockedReceipt: dockedReceipt(pilot) });
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.deepEqual(ids(body.docking.effects), [aboard.id]);
    assert.deepEqual(ids(body.crew_morale), [aboard.id]);
    assert.deepEqual([(await row(aboard)).morale, (await row(held)).morale], [70, 40]);
  });
});

describe('an undock while customs hold a member', () => {
  test('rolls FLAKY only for the member aboard', async () => {
    const pilot = await newPilot('Held');
    const station = randomUUID();
    const undockedAtMs = Date.now() - 1000;
    const leaver = () => {
      let id;
      do { id = randomUUID(); } while (!flakyDeparture({ id, quirkId: 'Q12', morale: 70 }, station, undockedAtMs));
      return addCrew(pilot, { id, quirkId: 'Q12', morale: 70 });
    };
    const aboard = await leaver();
    const held = await leaver();
    await hold(held, 70);
    const res = await call(pilot, 'POST', '/game/ship/undock', { undockReceipt: undockReceipt(pilot, { stationEntityId: station, undockedAtMs }) });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(json(res).departed_crew, [aboard.id]);
    assert.equal(await row(aboard), null);
    assert.equal((await row(held)).morale, 70);
  });
});

describe('mission morale while customs hold a member', () => {
  async function holdMission(pilot) {
    const offer = signedOffer(pilot, { type: 'MISSION_TYPE_RESEARCH', required_berths: 0 });
    const res = await call(pilot, 'POST', '/game/missions/accept', { offer, dockedReceipt: receiptAtOrigin(pilot, offer) });
    assert.equal(res.statusCode, 200, res.body);
    return offer;
  }

  test('an abandon costs only the member aboard', async () => {
    const { pilot, aboard, held } = await pair({ quirkId: PERFECTIONIST });
    const offer = await holdMission(pilot);
    await update(aboard, { morale: 75 });
    await hold(held, 75);
    const res = await call(pilot, 'POST', '/game/missions/abandon', { missionId: offer.mission_id });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(ids(json(res).crew_morale), [aboard.id]);
    assert.deepEqual([(await row(aboard)).morale, (await row(held)).morale], [67, 75]);
  });

  test('a dismissal or stand-down mid-mission costs only the crew aboard', async () => {
    for (const [action, stoodDown] of [['dismiss', false], ['standby', true]]) {
      const { pilot, aboard, held } = await pair();
      const leaver = await addCrew(pilot, { crewClass: 'CHEF', quirkId: NEUTRAL });
      await holdMission(pilot);
      await update(aboard, { morale: 60 });
      await update(leaver, { morale: 60 });
      await hold(held, 60);
      const res = await call(pilot, 'POST', `/game/crew/${action}`, { crewId: leaver.id, dockedReceipt: dockedReceipt(pilot, { dockedEntityId: randomUUID() }) });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(ids(json(res).crew_morale).sort(), [aboard.id, ...(stoodDown ? [leaver.id] : [])].sort());
      assert.deepEqual([(await row(aboard)).morale, (await row(held)).morale], [52, 60]);
    }
  });
});
