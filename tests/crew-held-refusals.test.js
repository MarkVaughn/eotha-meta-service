// A crew member customs hold is not aboard: they cannot be trained or treated, and a claim naming them as away team
// is refused until the hold ends, unless its mission ended before they were seized.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { addCrew, app, call, closeApp, credits, dockedReceipt, json, newPilot, setCredits } from './helpers.js';
import { MIN, crewRow, records, refusals, settle, signedClaim } from './expedition-helpers.js';
import { DETENTION_MS } from '../src/config/customs.js';

before(async () => { await app.ready(); });
after(closeApp);

const heldUntil = () => new Date(Date.now() + 20 * MIN);
const release = (member) => app.prisma.crewMember.update({ where: { id: member.id }, data: { detainedUntil: new Date(Date.now() - 1000) } });
const act = (pilot, route, member) => call(pilot, 'POST', `/game/crew/${route}`, { crewId: member.id, dockedReceipt: dockedReceipt(pilot) });
const ledger = (pilot) => app.prisma.creditLedger.findMany({ where: { playerId: pilot.id }, orderBy: { id: 'asc' } });

describe('training and trauma treatment of a member customs hold', () => {
  const cases = {
    promote: {
      member: { seniorityXp: 1500 },
      changed: (stored) => assert.equal(stored.rank, 'ADEPT')
    },
    'treat-trauma': {
      member: { traumaUntil: new Date(Date.now() + 60 * MIN), traumaType: 'CONCUSSION', morale: 30 },
      changed: (stored) => assert.equal(stored.traumaUntil, null)
    }
  };
  for (const [route, { member, changed }] of Object.entries(cases)) {
    test(`${route}: refused with nothing charged or changed, and done once the hold ends`, async () => {
      const pilot = await newPilot('Held');
      const detainedUntil = heldUntil();
      const held = await addCrew(pilot, { ...member, detainedUntil });
      await setCredits(pilot, 5000);
      const stored = await crewRow(held);
      const entries = await ledger(pilot);

      const res = await act(pilot, route, held);
      assert.equal(res.statusCode, 409, res.body);
      assert.equal(json(res).error, 'crew_detained');
      assert.equal(json(res).detainedUntil, detainedUntil.toISOString());
      assert.equal(await credits(pilot), 5000);
      assert.deepEqual(await crewRow(held), stored);
      assert.deepEqual(await ledger(pilot), entries);

      await release(held);
      const done = await act(pilot, route, held);
      assert.equal(done.statusCode, 200, done.body);
      changed(await crewRow(held));
      assert.ok(await credits(pilot) < 5000);
    });
  }
});

describe('settling an expedition with a member customs hold', () => {
  const team = async (pilot, detainedUntil) => ({
    free: await addCrew(pilot, { crewClass: 'SCIENCE', wageShareBp: 1000 }),
    held: await addCrew(pilot, { crewClass: 'ENGINEER', wageShareBp: 1000, detainedUntil })
  });
  const claimFor = (pilot, members, overrides = {}) => signedClaim(pilot, [], {
    rewardCredits: 10_000,
    captainXp: 0,
    crewStates: members.map((member) => ({ crewId: member.id, moraleDelta: 5, seniorityXpEarned: 7 })),
    ...overrides
  });

  test('is refused whole with nothing recorded or changed, and settles once the hold ends', async () => {
    const p = await newPilot('AwayHeld');
    const { free, held } = await team(p, heldUntil());
    const claim = claimFor(p, [free, held]);
    const before = [await crewRow(free), await crewRow(held)];

    const res = await settle(p, claim);
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(json(res).code, 'away_team_crew_detained');
    assert.deepEqual(json(res).crew_ids, [held.id]);
    assert.equal(json(res).recorded, false);
    assert.equal(await credits(p), 0);
    assert.equal((await records(p)).length, 0);
    assert.equal((await refusals(p)).length, 0);
    assert.deepEqual([await crewRow(free), await crewRow(held)], before);

    await release(held);
    const settled = await settle(p, claim);
    assert.equal(settled.statusCode, 200, settled.body);
    assert.equal(json(settled).crew_share_credits, 2000);
  });

  test('a mission that ended no later than the seizure settles, the held member\'s pay included', async () => {
    for (const before of [MIN, 0]) {
      const p = await newPilot('Earlier');
      const detainedUntil = heldUntil();
      const { free, held } = await team(p, detainedUntil);
      const completedAtMs = detainedUntil.getTime() - DETENTION_MS - before;
      const res = await settle(p, claimFor(p, [free, held], { completedAtMs }));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).crew_share_credits, 2000);
      assert.equal(await credits(p), 8000);
      const stored = await crewRow(held);
      assert.equal(stored.seniorityXp, 7);
      assert.ok(stored.morale > held.morale);
      assert.equal(stored.detainedUntil.getTime(), detainedUntil.getTime());
    }
  });

  test('an away team without the held member settles', async () => {
    const p = await newPilot('Without');
    const { free, held } = await team(p, heldUntil());
    const res = await settle(p, claimFor(p, [free]));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).crew_share_credits, 1000);
    assert.deepEqual(await crewRow(held), held);
  });
});
