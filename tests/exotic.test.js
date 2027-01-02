// The exotic grade (eotha-contracts 1.88.0): what it does, the blueprint routes and raising an exotic part.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { app, call, closeApp, credits, dockedReceipt, json, newPilot, setCredits } from './helpers.js';
import { computeShipAttributes } from '../src/config/components.js';
import { computeCombatClaim } from '../src/lib/combat-orders.js';
import { ComponentType } from '../src/lib/contracts/penalty/eotha/common/v1/ship.js';

before(async () => { await app.ready(); });
after(closeApp);

const result = (name) => `EXOTIC_WORK_RESULT_${name}`;
const attributes = (type, tier, quality = 'EXOTIC') => computeShipAttributes([{ type, tier, quality, healthPct: 100 }]);

describe('what an exotic part does', () => {
  test('adds 35% to what its grade scales, within the ceilings', () => {
    assert.ok(Math.abs(attributes('HULL', 2).max_hull_hp - 337.5) < 1e-9);
    assert.equal(attributes('ENGINES', 5).max_speed_mps, 343);
    assert.equal(attributes('STEALTH', 5).stealth_rating, 0.95);
  });

  test('has its own values on the four parts', () => {
    assert.deepEqual([1, 2, 3, 4, 5].map((tier) => attributes('LIFE_SUPPORT', tier).passenger_capacity), [5, 8, 16, 29, 67]);
    assert.deepEqual([1, 2, 3].map((tier) => attributes('LANDER', tier).lander_capacity), [4, 6, 8]);
    assert.equal(attributes('HARVESTER', 3).extraction_rate_mult, 1.35);
    assert.equal(attributes('ENGINES', 5).hyper_jump_return_ms, 28_800_000);
    assert.equal(attributes('ENGINES', 4).hyper_jump_return_ms, undefined);
  });

  test('takes half the wear in fights', () => {
    const { aggregates } = computeCombatClaim({ components: [{ type: 'ENGINES', tier: 2, quality: 'EXOTIC', healthPct: 100 }] });
    assert.equal(aggregates.quality_wear_mult_milli.ENGINES, 500);
  });
});

const give = (pilot, blueprints = 1) => app.prisma.shellworldPilot.upsert({
  where: { playerId: pilot.id }, update: { blueprints }, create: { playerId: pilot.id, blueprints }
});
const fit = async (pilot, type, data) => {
  const { id: spaceshipId } = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
  await app.prisma.shipComponentRecord.upsert({
    where: { spaceshipId_type: { spaceshipId, type } }, update: data, create: { spaceshipId, type, ...data }
  });
};
const component = (pilot, type) => app.prisma.shipComponentRecord.findFirst({ where: { type, spaceship: { playerId: pilot.id } } });
const held = async (pilot) => json(await call(pilot, 'GET', '/game/ship/exotic')).held;

async function owner(money = 100_000, blueprints = 1) {
  const pilot = await newPilot('Exotic');
  await call(pilot, 'GET', '/ship/loadout');
  await setCredits(pilot, money);
  await give(pilot, blueprints);
  return pilot;
}
const work = async (pilot, type, receipt = dockedReceipt(pilot)) => {
  const res = await call(pilot, 'POST', '/game/ship/exotic', { componentType: `COMPONENT_TYPE_${type}`, dockedReceipt: receipt });
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
};
const quote = async (pilot, receipt = dockedReceipt(pilot)) => {
  const res = await call(pilot, 'POST', '/game/ship/exotic/quote', { dockedReceipt: receipt });
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
};

describe('exotic work', () => {
  test('charges the labour and one blueprint once, without repairing', async () => {
    const pilot = await owner(1000, 2);
    await fit(pilot, 'ENGINES', { healthPct: 60 });
    // The dock does no Artisan work and sells only Cheap parts: it still handles the drive.
    const done = await work(pilot, 'ENGINES', dockedReceipt(pilot, { stockedQualityMask: 0b0010 }));
    assert.deepEqual([done.result, done.credits_charged, done.credits, done.blueprints.held], [result('OK'), 38, 962, 1]);
    assert.ok(Math.abs(done.attributes.max_speed_mps - 20 * 1.35 * 0.6) < 1e-9);
    assert.ok(done.token);
    const row = await component(pilot, 'ENGINES');
    assert.deepEqual([row.quality, row.healthPct], ['EXOTIC', 60]);

    const repeat = await work(pilot, 'ENGINES');
    assert.deepEqual([repeat.result, repeat.credits_charged, repeat.token], [result('NO_EFFECT'), 0, undefined]);
    assert.deepEqual([await credits(pilot), await held(pilot)], [962, 1]);
  });

  test('two requests at once use one blueprint', async () => {
    const pilot = await owner(1000, 2);
    const receipt = dockedReceipt(pilot);
    const both = await Promise.all([work(pilot, 'HULL', receipt), work(pilot, 'HULL', receipt)]);
    assert.deepEqual(both.map((done) => done.result).sort(), [result('NO_EFFECT'), result('OK')]);
    assert.equal(await held(pilot), 1);
  });

  test('quotes every fitted component in ComponentType order and changes nothing', async () => {
    const pilot = await owner(0, 1);
    await fit(pilot, 'LIFE_SUPPORT', { quality: 'ARTISAN' });
    await fit(pilot, 'ENERGY', { quality: 'EXOTIC' });
    const { blueprints, components } = await quote(pilot);
    assert.deepEqual(blueprints, { held: 1, bonus_pct: 35, wear_pct: 50, labour_pct: 15 });
    const numbers = components.map((c) => ComponentType[c.component_type]);
    assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b));
    const of = (type) => components.find((c) => c.component_type === `COMPONENT_TYPE_${type}`);
    assert.equal(of('LANDER'), undefined);
    assert.deepEqual([of('ENERGY').result, of('ENERGY').labour_credits, of('ENERGY').attributes_after],
      [result('NO_EFFECT'), 0, undefined]);
    // A blueprint is worth something on Artisan life support at every tier, tier 1 included.
    assert.deepEqual([of('LIFE_SUPPORT').result, of('LIFE_SUPPORT').attributes_after.passenger_capacity],
      [result('INSUFFICIENT_CREDITS'), 5]);
    assert.deepEqual([of('HULL').result, of('HULL').labour_credits], [result('INSUFFICIENT_CREDITS'), 38]);
    assert.ok(of('HULL').attributes_after.max_hull_hp > 100);
    assert.equal(await held(pilot), 1);
  });

  test('refuses what is not fitted, what the dock cannot handle, low standing and no blueprint', async () => {
    const pilot = await owner(100_000, 1);
    assert.equal((await work(pilot, 'LANDER')).result, result('NOT_FITTED'));
    assert.equal((await work(pilot, 'HULL', dockedReceipt(pilot, { outfittingStock: [] }))).result, result('DOCK_CANNOT'));
    await fit(pilot, 'HULL', { tier: 5 });
    assert.equal((await work(pilot, 'HULL', dockedReceipt(pilot, { controllingFactionId: 'alpha' }))).result, result('STANDING_TOO_LOW'));
    await give(pilot, 0);
    const bare = await work(pilot, 'HULL');
    assert.deepEqual([bare.result, bare.credits_charged, await credits(pilot)], [result('NO_BLUEPRINT'), 0, 100_000]);
    assert.equal((await component(pilot, 'HULL')).quality, 'BASIC');
  });

  test('needs a docked receipt', async () => {
    const pilot = await owner();
    const res = await call(pilot, 'POST', '/game/ship/exotic', { componentType: 'COMPONENT_TYPE_HULL' });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(json(res).code, 'docked_receipt_required');
  });
});

describe('raising an exotic part', () => {
  const upgrade = (pilot, qualityGrade, receipt = dockedReceipt(pilot)) =>
    call(pilot, 'POST', '/ship/upgrade', { componentType: 'ENGINES', targetTier: 2, qualityGrade, dockedReceipt: receipt });
  const engineerOf = async () => {
    const pilot = await owner(10_000);
    await fit(pilot, 'HULL', { tier: 2 });
    return pilot;
  };

  test('costs the same whether the blueprint was used before or after', async () => {
    const early = await engineerOf();
    await work(early, 'ENGINES');
    const raised = await upgrade(early, 'EXOTIC', dockedReceipt(early, { stockedQualityMask: 0b0010 }));
    assert.equal(raised.statusCode, 200, raised.body);
    assert.deepEqual([json(raised).cost, json(raised).qualityGrade], [862, 'EXOTIC']);

    const late = await engineerOf();
    assert.equal((await upgrade(late, 'BASIC')).statusCode, 200);
    await work(late, 'ENGINES');
    assert.deepEqual([await credits(early), await credits(late)], [9100, 9100]);
  });

  test('costs the same in either order at a faction dock that gives a standing discount', async () => {
    const alpha = { controllingFactionId: 'alpha' };
    const spent = async (blueprintFirst) => {
      const pilot = await owner(100_000);
      await fit(pilot, 'HULL', { tier: 3 });
      await app.prisma.playerReputation.upsert({
        where: { playerId_factionId: { playerId: pilot.id, factionId: 'alpha' } },
        update: { standing: 500 }, create: { playerId: pilot.id, factionId: 'alpha', standing: 500 }
      });
      const raise = async (qualityGrade) => {
        const res = await call(pilot, 'POST', '/ship/upgrade',
          { componentType: 'HULL', targetTier: 5, qualityGrade, dockedReceipt: dockedReceipt(pilot, alpha) });
        assert.equal(res.statusCode, 200, res.body);
      };
      if (blueprintFirst) await work(pilot, 'HULL', dockedReceipt(pilot, alpha));
      await raise(blueprintFirst ? 'EXOTIC' : 'BASIC');
      if (!blueprintFirst) await work(pilot, 'HULL', dockedReceipt(pilot, alpha));
      return 100_000 - await credits(pilot);
    };
    assert.equal(await spent(true), await spent(false));
  });

  test('takes EXOTIC only on an exotic part, which no lower grade replaces', async () => {
    const pilot = await engineerOf();
    const refused = await upgrade(pilot, 'EXOTIC');
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal(json(refused).code, 'exotic_blueprint_required');
    await work(pilot, 'ENGINES');
    assert.equal(json(await upgrade(pilot, 'ARTISAN')).code, 'quality_downgrade_refused');
  });
});
