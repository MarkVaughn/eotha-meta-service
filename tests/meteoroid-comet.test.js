import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CATALOGED_COMPONENT_TYPES, app, call, closeApp, credits, dockedReceipt, json, newPilot, setCredits } from './helpers.js';
import { LIQUID_RESOURCE_TYPES, LIQUID_STORAGE_MIN_CARGO_TIER, DEFAULT_ORE_BASE_PRICE, basePriceOf } from '../src/config/cargo.js';
import {
  COMPONENT_TYPES,
  ESSENTIAL_COMPONENTS,
  TIER_UPGRADE_COST,
  computeShipAttributes,
  defaultComponents,
  hullBudget,
  totalSubsystemPoints
} from '../src/config/components.js';
import { ComponentType } from '../src/lib/contracts/penalty/eotha/common/v1/ship.js';
import { planExportClearance } from '../src/lib/export-toll.js';

const commodities = JSON.parse(readFileSync(new URL('../src/lib/contracts/commodities.json', import.meta.url), 'utf8'));
const grantSql = readFileSync(
  new URL('../prisma/migrations/20261128000000_harvester_component/migration.sql', import.meta.url), 'utf8'
);

describe('commodity base prices', () => {
  test('come from the vendored contracts commodities.json, as whole credits', () => {
    for (const [type, { base_price: price }] of Object.entries(commodities)) {
      assert.ok(Number.isInteger(price) && price > 0, type);
      assert.equal(basePriceOf(type), price, type);
    }
    assert.equal(basePriceOf('UNLISTED_ORE'), DEFAULT_ORE_BASE_PRICE);
  });

  test('pay the basic ores at their raised prices', () => {
    const raised = {
      FERRITE: 20, TITANIUM: 30, IRON: 25, REGOLITH_IRON: 7, REGOLITH_ALUMINUM: 7, REGOLITH_TITANIUM: 10,
      REGOLITH_SILICON: 5, ALUMINUM: 24, SILICON: 18
    };
    for (const [type, price] of Object.entries(raised)) assert.equal(basePriceOf(type), price, type);
  });

  // The engine pays a cargo (gather) contract GATHER_CREDITS_PER_M3 = 100 cr per m3 of titanium, on top of its base
  // and route pay; a typical lot is grade 4 at 75 % purity.
  test('keep cargo contract pay at least twice the market price of titanium', () => {
    const lots = [{
      resource_type: 'TITANIUM', units_milli: 1_000_000, grade: 4, purity_bp: 7500,
      origin_system_h3: '8828308281fffff', origin_faction_id: 'alpha', customs_status: 'DOMESTIC_OR_FREE'
    }];
    const { valueCredits } = planExportClearance(lots, {
      systemH3: '8828308281fffff', factionId: 'alpha', standing: 0, activeColors: null
    });
    assert.ok(2 * valueCredits <= 100 * 1000, `${valueCredits} cr per 1000 m3`);
  });

  test('value the meteoroid and comet commodities in the export toll', () => {
    const origin = { origin_system_h3: '8828308281fffff', origin_faction_id: 'alpha', customs_status: 'DOMESTIC_OR_FREE' };
    const options = { systemH3: '8828308281fffff', factionId: 'alpha', standing: 0, activeColors: null };
    // 10 m3 of pure grade 0 ore is worth 25 times its base price: the price curve is 2.5 at 100% purity.
    for (const type of ['IRON', 'NICKEL', 'WATER', 'LIQUID_OXYGEN', 'LIQUID_HYDROGEN']) {
      const lots = [{ resource_type: type, units_milli: 10_000, grade: 0, purity_bp: 10_000, ...origin }];
      assert.equal(planExportClearance(lots, options).valueCredits, 25 * commodities[type].base_price, type);
    }
  });

  test('the liquids are the comet volatiles, held from CARGO Tier 2', () => {
    assert.deepEqual([...LIQUID_RESOURCE_TYPES].sort(), ['LIQUID_HYDROGEN', 'LIQUID_OXYGEN', 'WATER']);
    assert.equal(LIQUID_STORAGE_MIN_CARGO_TIER, 2);
  });
});

describe('harvester component', () => {
  test('is an essential Tier 1 part of every default loadout, signed as harvester_tier', () => {
    assert.equal(ComponentType[`COMPONENT_TYPE_${COMPONENT_TYPES.at(-1)}`], 13);
    assert.ok(ESSENTIAL_COMPONENTS.includes('HARVESTER'));
    assert.equal(defaultComponents().find((c) => c.type === 'HARVESTER').tier, 1);
    for (const tier of [1, 2, 3, 4, 5]) {
      assert.equal(computeShipAttributes([{ type: 'HARVESTER', tier }]).harvester_tier, tier);
    }
    // A loadout with no row for it still carries the Tier 1 harvester.
    assert.equal(computeShipAttributes([]).harvester_tier, 1);
  });

  test('cargo_tier is the installed hold tier, and 0 with none', () => {
    for (const tier of [0, 1, 2, 3, 4, 5]) {
      assert.equal(computeShipAttributes([{ type: 'CARGO', tier }]).cargo_tier, tier);
    }
  });

  test('every hull budget grew by one point, so no ship that fitted goes over with the free harvester', () => {
    const before = [6, 10, 18, 27, 36];
    before.forEach((budget, i) => assert.equal(hullBudget(i + 1), budget + 1));
    assert.equal(totalSubsystemPoints(defaultComponents()), hullBudget(1));
  });
});

describe('meteoroids and comets over HTTP', () => {
  before(async () => { await app.ready(); });
  after(async () => { await closeApp(); });

  const upgrade = (pilot, componentType, targetTier, receipt = dockedReceipt(pilot)) =>
    call(pilot, 'POST', '/ship/upgrade', { componentType, targetTier, dockedReceipt: receipt });
  const loadout = async (pilot) => json(await call(pilot, 'GET', '/ship/loadout'));
  const shipOf = (pilot) => app.prisma.spaceship.findFirst({ where: { playerId: pilot.id }, include: { components: true } });
  const harvesterRows = (ship) => ship.components.filter((c) => c.type === 'HARVESTER');

  // A ship as it was fitted before there were harvesters: a Tier 2 hull with all 10 of its old points spent.
  async function fullPreHarvesterShip(callsign) {
    const pilot = await newPilot(callsign);
    await loadout(pilot);
    const ship = await shipOf(pilot);
    await app.prisma.shipComponentRecord.deleteMany({ where: { spaceshipId: ship.id, type: 'HARVESTER' } });
    for (const [type, tier] of [['HULL', 2], ['RADAR', 5]]) {
      await app.prisma.shipComponentRecord.update({ where: { spaceshipId_type: { spaceshipId: ship.id, type } }, data: { tier } });
    }
    assert.equal(totalSubsystemPoints((await shipOf(pilot)).components), 10);
    return pilot;
  }

  function assertGrantedWithinBudget(ship) {
    assert.deepEqual(harvesterRows(ship).map((c) => [c.tier, c.quality, c.healthPct]), [[1, 'BASIC', 100]]);
    assert.equal(totalSubsystemPoints(ship.components), 11);
    assert.equal(hullBudget(2), 11);
  }

  test('the migration gives an existing ship a free Tier 1 harvester, once, within its budget', async () => {
    const pilot = await fullPreHarvesterShip('PreHarvest');
    const balance = await credits(pilot);
    await app.prisma.$executeRawUnsafe(grantSql);
    assertGrantedWithinBudget(await shipOf(pilot));
    await app.prisma.$executeRawUnsafe(grantSql);
    assertGrantedWithinBudget(await shipOf(pilot));
    assert.equal(await credits(pilot), balance);
  });

  test('a ship the migration never reached gets its harvester when a game route first locks it', async () => {
    const pilot = await fullPreHarvesterShip('NoMigration');
    const res = await loadout(pilot);
    assert.equal(res.components.find((c) => c.type === 'HARVESTER').tier, 1);
    assert.equal(res.ship_attributes.harvester_tier, 1);
    await loadout(pilot);
    assertGrantedWithinBudget(await shipOf(pilot));
  });

  test('is upgraded at a dock that stocks it, counts against the budget and cannot be removed', async () => {
    const pilot = await newPilot('Harvester');
    await setCredits(pilot, 100_000);
    // The whole catalog as the engine signs it, the harvester stocked to the tier CARGO is.
    const { COMPONENT_TYPE_CARGO: CARGO, COMPONENT_TYPE_HARVESTER: HARVESTER } = ComponentType;
    const catalog = CATALOGED_COMPONENT_TYPES.map((componentType) => ({ componentType, maxTier: [CARGO, HARVESTER].includes(componentType) ? 2 : 5 }));
    const stocked = () => dockedReceipt(pilot, { outfittingStock: catalog });

    // A dock with no harvester entry sells none, however well it stocks CARGO.
    const without = catalog.filter((entry) => entry.componentType !== HARVESTER);
    const unstocked = await upgrade(pilot, 'HARVESTER', 2, dockedReceipt(pilot, { outfittingStock: without }));
    assert.equal(unstocked.statusCode, 403);
    assert.equal(json(unstocked).code, 'component_not_stocked');

    const overBudget = await upgrade(pilot, 'HARVESTER', 2, stocked());
    assert.equal(overBudget.statusCode, 400);
    assert.match(json(overBudget).error, /Hull Tier 1 budget of 7 points/);

    const removed = await upgrade(pilot, 'HARVESTER', 0, stocked());
    assert.equal(removed.statusCode, 400);
    assert.match(json(removed).error, /essential component/);

    assert.equal((await upgrade(pilot, 'HULL', 2, stocked())).statusCode, 200);
    const bought = await upgrade(pilot, 'HARVESTER', 2, stocked());
    assert.equal(bought.statusCode, 200, bought.body);
    assert.equal(json(bought).cost, TIER_UPGRADE_COST[2]);
    assert.equal(app.jwt.verify(json(bought).token).ship_attributes.harvester_tier, 2);

    const pastStock = await upgrade(pilot, 'HARVESTER', 3, stocked());
    assert.equal(pastStock.statusCode, 403);
    assert.equal(json(pastStock).code, 'tier_not_stocked');
  });

  const holdLots = async (pilot, lots) => {
    await app.prisma.cargoLease.deleteMany({ where: { playerId: pilot.id } });
    await app.prisma.cargoLease.create({ data: { id: randomUUID(), playerId: pilot.id, generation: 1, lots } });
  };
  const lot = (resourceType) => ({ resource_type: resourceType, units_milli: 1_000, grade: 0, purity_bp: 10_000 });

  test('CARGO is not taken below Tier 2 while liquids are aboard', async () => {
    const pilot = await newPilot('LiquidHold');
    await setCredits(pilot, 100_000);
    assert.equal((await upgrade(pilot, 'HULL', 2)).statusCode, 200);
    const tanks = await upgrade(pilot, 'CARGO', 2);
    assert.equal(tanks.statusCode, 200);
    assert.equal(app.jwt.verify(json(tanks).token).ship_attributes.cargo_tier, 2);
    const balance = await credits(pilot);

    for (const liquid of LIQUID_RESOURCE_TYPES) {
      await holdLots(pilot, [lot('IRON'), lot(liquid)]);
      for (const target of [1, 0]) {
        const res = await upgrade(pilot, 'CARGO', target);
        assert.equal(res.statusCode, 400, `${liquid} to ${target}`);
        assert.equal(json(res).code, 'refusal_cargo_liquids_aboard', `${liquid} to ${target}`);
      }
    }

    // Without liquids the outfitter's ordinary refusal of a downgrade answers.
    await holdLots(pilot, [lot('IRON'), lot('NICKEL')]);
    const dry = await upgrade(pilot, 'CARGO', 1);
    assert.equal(dry.statusCode, 400);
    assert.equal(json(dry).code, undefined);
    assert.match(json(dry).error, /already at tier 2/);

    assert.equal(await credits(pilot), balance);
    assert.equal((await loadout(pilot)).components.find((c) => c.type === 'CARGO').tier, 2);
  });
});
