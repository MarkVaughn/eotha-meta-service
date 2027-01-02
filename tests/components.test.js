import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {
  PASSWORD, app, attestationHeaders, call, closeApp, credits, dockedReceipt, json, keysDir, newPilot, setCredits
} from './helpers.js';
import env from '../src/config/env.js';
import { devPassengersEnabled } from '../src/config/dev.js';
import prismaPlugin from '../src/plugins/prisma.js';
import securityPlugin from '../src/plugins/security.js';
import claimKeyPlugin from '../src/plugins/claim-key.js';
import shipRoutes from '../src/routes/ship/index.js';
import {
  computeShipAttributes,
  defaultComponents,
  COMPONENT_TYPES,
  OPTIONAL_COMPONENTS,
  clampPassengers,
  hullBudget,
  totalSubsystemPoints,
  upgradeCost,
  TIER_UPGRADE_COST,
  LANDER_TIER_UPGRADE_COST,
  maxComponentTierForHull,
  maxTierOf
} from '../src/config/components.js';
import { TRAIT_IDS } from '../src/config/captain.js';

describe('computeShipAttributes', () => {
  test('defaults missing components to Tier 1', () => {
    const a = computeShipAttributes([]);
    assert.equal(a.max_hull_hp, 100);
    assert.equal(a.dry_mass_kg, 1000);
    assert.equal(a.max_shield_hp, 50);
    assert.equal(a.shield_regen_rate, 5);
    assert.equal(a.radar_range_m, 500);
    assert.equal(a.identification_range_m, 150);
    assert.equal(a.cargo_capacity_m3, 20);
    assert.equal(a.stealth_rating, 0.0);
    assert.equal(a.signature_dissipation_rate, 1.0);
    assert.equal(a.weapon_dps, 10);
    assert.equal(a.weapon_range_m, 300);
    assert.equal(a.energy_capacity, 100);
    assert.equal(a.energy_regen_rate, 10);
    assert.equal(a.comms_range_m, 1000);
    assert.equal(a.max_speed_mps, 20);
    assert.equal(a.passenger_capacity, 3);
    assert.equal(a.crew_aboard, 0);
    assert.equal(a.harvester_tier, 1);
    assert.equal(a.harvester_health_pct, 100);
    assert.equal(a.cargo_tier, 1);
    assert.deepEqual(computeShipAttributes(), a);
  });

  test('computes Tier 5 values for every component', () => {
    const a = computeShipAttributes(COMPONENT_TYPES.map((type) => ({ type, tier: maxTierOf(type) })));
    assert.deepEqual(a, {
      max_hull_hp: 2000, dry_mass_kg: 4000, hull_tier: 5,
      max_shield_hp: 1000, shield_regen_rate: 50,
      radar_range_m: 4000, identification_range_m: 2000, cargo_capacity_m3: 320, stealth_rating: 0.8,
      signature_dissipation_rate: 2.2,
      weapon_dps: 200, weapon_range_m: 1000, weapon_energy_draw: 75, shield_energy_draw: 45, shield_tier: 5,
      energy_capacity: 1500, energy_regen_rate: 56.25,
      comms_range_m: 25000, max_speed_mps: 343,
      passenger_capacity: 50,
      sensor_range_m: 250, sensor_cooldown_mult: 0.4, sensor_tier: 5,
      lander_capacity: 6, lander_tier: 3,
      cargo_tier: 5, harvester_tier: 5, harvester_health_pct: 100,
      docking_time_mult: 1, extraction_rate_mult: 1, tuning_tolerance_hz: 100,
      ion_fog_shield_resist: 0, node_interference_resist: 0, crew_capability_flags: 0, covert_exposure_mult: 1,
      customs_evasion_mult: 1, bribe_cost_mult: 1, citadel_inspection_mult: 1,
      crew_aboard: 0, passengers_aboard: 0
    });
  });

  test('reports the HULL component tier as hull_tier for tiers 1 to 5', () => {
    for (let tier = 1; tier <= 5; tier++) {
      assert.equal(computeShipAttributes([{ type: 'HULL', tier }]).hull_tier, tier);
    }
    assert.equal(computeShipAttributes([]).hull_tier, 1);
  });

  test('passengers_aboard defaults to 0 and is clamped to the passenger capacity', () => {
    assert.equal(computeShipAttributes([]).passengers_aboard, 0);
    assert.equal(computeShipAttributes(defaultComponents()).passengers_aboard, 0);
    assert.equal(computeShipAttributes([], 2).passengers_aboard, 2);
    assert.equal(computeShipAttributes([], 40).passengers_aboard, 3);
    assert.equal(computeShipAttributes([{ type: 'LIFE_SUPPORT', tier: 4 }], 15).passengers_aboard, 15);
    assert.equal(computeShipAttributes([{ type: 'LIFE_SUPPORT', tier: 4 }], 23).passengers_aboard, 22);
    for (const bad of [-1, 1.5, NaN, null, undefined, '3']) {
      assert.equal(clampPassengers(bad, 10), 0, `${bad}`);
    }
  });

  test('maps every life support tier to its passenger capacity', () => {
    const expected = [3, 6, 12, 22, 50];
    expected.forEach((capacity, i) => {
      const a = computeShipAttributes([{ type: 'LIFE_SUPPORT', tier: i + 1 }]);
      assert.equal(a.passenger_capacity, capacity);
    });
  });

  test('Tier 0 optional components yield 0 stats (baseline nominal for rate multipliers)', () => {
    const zeroedAttrsByType = {
      SHIELDS: ['max_shield_hp', 'shield_regen_rate', 'shield_energy_draw', 'shield_tier'],
      WEAPONS: ['weapon_dps', 'weapon_range_m', 'weapon_energy_draw'],
      CARGO: ['cargo_capacity_m3', 'cargo_tier'],
      STEALTH: ['stealth_rating'],
      COMMS: ['comms_range_m'],
      LANDER: ['lander_capacity', 'lander_tier']
    };
    assert.deepEqual(Object.keys(zeroedAttrsByType).sort(), [...OPTIONAL_COMPONENTS].sort());

    for (const [type, attrs] of Object.entries(zeroedAttrsByType)) {
      const a = computeShipAttributes([{ type, tier: 0 }]);
      for (const attr of attrs) assert.equal(a[attr], 0, `${type} tier 0 expected ${attr} to be 0`);
    }

    const stealthOff = computeShipAttributes([{ type: 'STEALTH', tier: 0 }]);
    assert.equal(stealthOff.stealth_rating, 0);
    assert.equal(stealthOff.signature_dissipation_rate, 1.0);
  });

  test('reports the SHIELDS component tier as shield_tier for tiers 1 to 5, whatever the hull', () => {
    for (let tier = 1; tier <= 5; tier++) {
      assert.equal(computeShipAttributes([{ type: 'HULL', tier: 3 }, { type: 'SHIELDS', tier }]).shield_tier, tier);
    }
    assert.equal(computeShipAttributes([{ type: 'HULL', tier: 3 }, { type: 'SHIELDS', tier: 0 }]).shield_tier, 0);
  });

  test('quality, health and the captain do not change shield_tier', () => {
    const components = [{ type: 'SHIELDS', tier: 4, quality: 'ARTISAN', healthPct: 30 }];
    assert.equal(computeShipAttributes(components, 0, TRAIT_IDS).shield_tier, 4);
  });

  test('maps every energy tier to its recharge and every weapon and shield tier to its energy draw', () => {
    // The engine counts four seconds to a combat beat.
    const recharge = [40, 60, 87.5, 125, 225];
    const weaponDraw = [0, 10, 20, 40, 75];
    const shieldDraw = [0, 6, 10, 25, 45];
    for (let tier = 1; tier <= 5; tier++) {
      const a = computeShipAttributes(['ENERGY', 'WEAPONS', 'SHIELDS'].map((type) => ({ type, tier })));
      assert.equal(a.energy_regen_rate * 4, recharge[tier - 1], `tier ${tier}`);
      assert.equal(a.weapon_energy_draw, weaponDraw[tier - 1], `tier ${tier}`);
      assert.equal(a.shield_energy_draw, shieldDraw[tier - 1], `tier ${tier}`);
    }
  });

  test('quality, health and the captain do not change the energy draws', () => {
    const components = ['WEAPONS', 'SHIELDS'].map((type) => ({ type, tier: 4, quality: 'ARTISAN', healthPct: 30 }));
    const a = computeShipAttributes(components, 0, TRAIT_IDS);
    assert.deepEqual([a.weapon_energy_draw, a.shield_energy_draw], [40, 25]);
  });

  test('an Engineer\'s overdrive of the shields raises their energy draw', () => {
    const engineer = { crewClass: 'ENGINEER', rank: 'MASTER', morale: 75, status: 'ACTIVE', quirkId: 'Q01', juryRigComponentTypes: ['SHIELDS'] };
    const components = [{ type: 'SHIELDS', tier: 2 }, { type: 'WEAPONS', tier: 2 }];
    const a = computeShipAttributes(components, 0, [], [engineer]);
    assert.deepEqual([a.weapon_energy_draw, a.shield_energy_draw], [10, 10]);
    assert.equal(a.shield_tier, 3);
    assert.equal(computeShipAttributes([{ type: 'SHIELDS', tier: 0 }], 0, [], [engineer]).shield_tier, 0);
  });

  test('maps every lander tier to its away-team capacity and tier', () => {
    const capacity = [2, 4, 6];
    capacity.forEach((expected, i) => {
      const a = computeShipAttributes([{ type: 'LANDER', tier: i + 1 }]);
      assert.equal(a.lander_capacity, expected);
      assert.equal(a.lander_tier, i + 1);
    });
  });

  test('a ship with no lander signs lander_capacity and lander_tier 0 (no lander on the wire)', () => {
    const none = { lander_capacity: 0, lander_tier: 0 };
    const pick = (a) => ({ lander_capacity: a.lander_capacity, lander_tier: a.lander_tier });
    // Unequipped, absent, or an invalid tier: never a lander, unlike the other optional components (Tier 1).
    assert.deepEqual(pick(computeShipAttributes(defaultComponents())), none);
    assert.deepEqual(pick(computeShipAttributes([])), none);
    assert.deepEqual(pick(computeShipAttributes([{ type: 'LANDER', tier: 0 }])), none);
    for (const tier of [4, 5, 6, -1, 2.5, null, undefined, 'x']) {
      assert.deepEqual(pick(computeShipAttributes([{ type: 'LANDER', tier }])), none, `${tier}`);
    }
  });

  test('the lander has three tiers: a stored tier above 3 is no lander, and Artisan seats one more, whatever the health', () => {
    assert.equal(maxTierOf('LANDER'), 3);
    assert.equal(maxTierOf('RADAR'), 5);
    assert.equal(computeShipAttributes([{ type: 'LANDER', tier: 3 }]).lander_capacity, 6);
    for (const tier of [4, 5]) {
      const a = computeShipAttributes([{ type: 'LANDER', tier }]);
      assert.equal(a.lander_capacity, 0, `${tier}`);
      assert.equal(a.lander_tier, 0, `${tier}`);
    }
    const base = computeShipAttributes([{ type: 'LANDER', tier: 2 }]);
    for (const [quality, seats] of [['CHEAP', [2, 4, 6]], ['BASIC', [2, 4, 6]], ['ARTISAN', [3, 5, 7]]]) {
      seats.forEach((expected, i) => {
        const a = computeShipAttributes([{ type: 'LANDER', tier: i + 1, quality, healthPct: 40 }]);
        assert.equal(a.lander_capacity, expected, `${quality} ${i + 1}`);
        assert.equal(a.lander_tier, i + 1, quality);
      });
    }
    assert.equal(base.lander_capacity, 4);
  });

  test('mixes tiers and is deterministic', () => {
    const comps = [{ type: 'HULL', tier: 3 }, { type: 'ENGINES', tier: 2 }];
    const a = computeShipAttributes(comps);
    assert.equal(a.max_hull_hp, 500);
    assert.equal(a.dry_mass_kg, 2200);
    assert.equal(a.max_speed_mps, 40);
    assert.equal(a.radar_range_m, 500);
    assert.equal(a.identification_range_m, 150);
    assert.deepEqual(computeShipAttributes(comps), a);
  });

  test('maps every engine tier to its speed in m/s', () => {
    const expected = [20, 40, 85, 170, 343];
    expected.forEach((speed, i) => {
      const a = computeShipAttributes([{ type: 'ENGINES', tier: i + 1 }]);
      assert.equal(a.max_speed_mps, speed);
    });
  });

  test('maps every radar tier to its identification range', () => {
    const expected = [150, 350, 700, 1100, 2000];
    expected.forEach((range, i) => {
      const a = computeShipAttributes([{ type: 'RADAR', tier: i + 1 }]);
      assert.equal(a.identification_range_m, range);
    });
  });

  test('maps every stealth tier to its signature dissipation rate', () => {
    const expected = [1.0, 1.25, 1.5, 1.8, 2.2];
    expected.forEach((rate, i) => {
      const a = computeShipAttributes([{ type: 'STEALTH', tier: i + 1 }]);
      assert.equal(a.signature_dissipation_rate, rate);
    });
  });

  test('falls back to Tier 1 signature dissipation rate for invalid tiers', () => {
    for (const tier of [0, 6, 2.5, null, undefined, 'x']) {
      const a = computeShipAttributes([{ type: 'STEALTH', tier }]);
      assert.equal(a.signature_dissipation_rate, 1.0);
    }
  });

  test('falls back to Tier 1 identification range for invalid tiers', () => {
    for (const tier of [0, 6, 2.5, null, undefined, 'x']) {
      const a = computeShipAttributes([{ type: 'RADAR', tier }]);
      assert.equal(a.identification_range_m, 150);
    }
  });
});

describe('hullBudget', () => {
  test('maps hull tiers 1-5 to their subsystem point budgets', () => {
    assert.equal(hullBudget(1), 7);
    assert.equal(hullBudget(2), 11);
    assert.equal(hullBudget(3), 19);
    assert.equal(hullBudget(4), 28);
    assert.equal(hullBudget(5), 37);
  });

  test('sums non-hull component tiers for totalSubsystemPoints', () => {
    assert.equal(totalSubsystemPoints(defaultComponents()), 7);
    assert.equal(totalSubsystemPoints([{ type: 'HULL', tier: 5 }, { type: 'RADAR', tier: 3 }]), 3);
  });

  test('counts lander tier points against the hull budget', () => {
    const withLander = (tier) => [...defaultComponents().filter((c) => c.type !== 'LANDER'), { type: 'LANDER', tier }];
    assert.equal(totalSubsystemPoints(defaultComponents()), 7);
    assert.equal(totalSubsystemPoints(withLander(1)), 8);
    assert.equal(totalSubsystemPoints(withLander(3)), 10);
    // The default Tier 1 loadout fills the Tier 1 hull, so even a Tier 1 lander exceeds it; a Tier 2 hull fits a Tier 3 one.
    assert.ok(totalSubsystemPoints(withLander(1)) > hullBudget(1));
    assert.ok(totalSubsystemPoints(withLander(3)) <= hullBudget(2));
    assert.equal(totalSubsystemPoints([{ type: 'LANDER', tier: 0 }]), 0);
  });
});

describe('upgradeCost', () => {
  test('charges each tier step once, so multi-tier upgrades sum their steps', () => {
    assert.equal(upgradeCost(1, 2), TIER_UPGRADE_COST[2]);
    assert.equal(upgradeCost(0, 1), TIER_UPGRADE_COST[1]);
    assert.equal(upgradeCost(1, 3), TIER_UPGRADE_COST[2] + TIER_UPGRADE_COST[3]);
    assert.equal(upgradeCost(0, 5), Object.values(TIER_UPGRADE_COST).reduce((a, b) => a + b, 0));
    assert.equal(upgradeCost(3, 3), 0);
  });

  test('prices the lander on its own table: 500, 2000 and 6000 credits for tiers 1 to 3', () => {
    assert.equal(upgradeCost(0, 1, 'LANDER'), 500);
    assert.equal(upgradeCost(1, 2, 'LANDER'), 2000);
    assert.equal(upgradeCost(2, 3, 'LANDER'), 6000);
    assert.equal(upgradeCost(0, 3, 'LANDER'), 8500);
    assert.deepEqual(Object.keys(LANDER_TIER_UPGRADE_COST), ['1', '2', '3']);
    // There is no price for a tier the lander does not have.
    assert.throws(() => upgradeCost(3, 4, 'LANDER'), RangeError);
    assert.throws(() => upgradeCost(0, 5, 'LANDER'), RangeError);
    // Other components keep the flat table, with or without a type.
    assert.equal(upgradeCost(0, 1, 'RADAR'), TIER_UPGRADE_COST[1]);
    assert.equal(upgradeCost(0, 3), TIER_UPGRADE_COST[1] + TIER_UPGRADE_COST[2] + TIER_UPGRADE_COST[3]);
  });
});

describe('component tier cap', () => {
  test('no component may be fitted more than one tier above the hull', () => {
    assert.deepEqual([1, 2, 3, 4, 5].map(maxComponentTierForHull), [2, 3, 4, 5, 5]);
    // A missing or out-of-range hull tier is held to the tiers a hull has.
    assert.equal(maxComponentTierForHull(undefined), 2);
    assert.equal(maxComponentTierForHull(9), 5);
  });
});

describe('ship components over HTTP', () => {
  before(async () => { await app.ready(); });
  after(async () => { await closeApp(); });

  const upgrade = (pilot, componentType, targetTier) =>
    call(pilot, 'POST', '/ship/upgrade', { componentType, targetTier, dockedReceipt: dockedReceipt(pilot) });
  const loadout = async (pilot) => json(await call(pilot, 'GET', '/ship/loadout'));
  const tierOf = (lo, type) => lo.components.find((c) => c.type === type).tier;

  test('a component above the hull tier + 1 is refused, and nothing is charged or changed', async () => {
    const pilot = await newPilot('TierCap');
    await setCredits(pilot, 100_000);
    assert.equal((await upgrade(pilot, 'HULL', 2)).statusCode, 200);
    const balance = await credits(pilot);

    for (const [componentType, targetTier] of [['WEAPONS', 4], ['SHIELDS', 5], ['ENGINES', 4]]) {
      const res = await upgrade(pilot, componentType, targetTier);
      assert.equal(res.statusCode, 400, `${componentType} ${targetTier}`);
      assert.equal(json(res).code, 'tier_above_hull_cap');
      assert.equal(json(res).maxTier, 3);
      assert.equal(json(res).hullTier, 2);
    }
    assert.equal(await credits(pilot), balance);
    assert.equal(tierOf(await loadout(pilot), 'WEAPONS'), 0);

    // Tier 3 is within the cap (and the Tier 2 hull's budget: 7 + 3 of 11 points).
    const capped = await upgrade(pilot, 'WEAPONS', 3);
    assert.equal(capped.statusCode, 200, capped.body);
    assert.equal(tierOf(await loadout(pilot), 'WEAPONS'), 3);

    // A bigger hull lifts the cap.
    assert.equal((await upgrade(pilot, 'HULL', 3)).statusCode, 200);
    const tierFour = await upgrade(pilot, 'WEAPONS', 4);
    assert.equal(tierFour.statusCode, 200);
    assert.equal(json(tierFour).ship_attributes.weapon_energy_draw, 40);
    assert.equal(json(await upgrade(pilot, 'WEAPONS', 5)).code, 'tier_above_hull_cap');
  });

  test('a part already above the cap stays, but is never bought again at that tier', async () => {
    const pilot = await newPilot('TierCapLegacy');
    await setCredits(pilot, 100_000);
    assert.equal((await upgrade(pilot, 'HULL', 2)).statusCode, 200);
    const ship = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
    await app.prisma.shipComponentRecord.update({ where: { spaceshipId_type: { spaceshipId: ship.id, type: 'ENGINES' } }, data: { tier: 4 } });
    const balance = await credits(pilot);

    const regrade = await call(pilot, 'POST', '/ship/upgrade', { componentType: 'ENGINES', targetTier: 4, qualityGrade: 'ARTISAN', dockedReceipt: dockedReceipt(pilot) });
    assert.equal(regrade.statusCode, 400);
    assert.equal(json(regrade).code, 'tier_above_hull_cap');
    assert.equal(await credits(pilot), balance);
    const lo = await loadout(pilot);
    assert.equal(tierOf(lo, 'ENGINES'), 4);
    assert.equal(lo.ship_attributes.max_speed_mps, 170);
  });

  test('login embeds default ship attributes in the JWT', async () => {
    const pilot = await newPilot('Shipper');
    const decoded = app.jwt.verify(pilot.token);
    assert.deepEqual(decoded.ship_attributes, computeShipAttributes(defaultComponents()));
    assert.equal(decoded.ship_attributes.identification_range_m, 150);
    assert.equal(decoded.ship_attributes.signature_dissipation_rate, 1.0);
    assert.equal(decoded.ship_attributes.hull_tier, 1);
  });

  test('a lander is bought at its own price, counts against the hull budget and is signed into the token', async () => {
    const pilot = await newPilot('Lander');
    await setCredits(pilot, 100_000);
    const start = await loadout(pilot);
    assert.equal(start.ship_attributes.lander_capacity, 0);
    assert.equal(start.ship_attributes.lander_tier, 0);
    assert.equal(app.jwt.verify(pilot.token).ship_attributes.lander_capacity, 0);

    // A Tier 1 hull may not fit a lander at all (see tests/lander-gate.test.js).
    const restricted = await upgrade(pilot, 'LANDER', 1);
    assert.equal(restricted.statusCode, 403);
    assert.equal(json(restricted).code, 'lander_restricted_guest_or_t1');
    assert.equal((await upgrade(pilot, 'HULL', 2)).statusCode, 200);

    const before = await credits(pilot);
    const bought = await upgrade(pilot, 'LANDER', 2);
    assert.equal(bought.statusCode, 200);
    const body = json(bought);
    assert.equal(body.cost, 500 + 2000);
    assert.equal(await credits(pilot), before - 2500);
    assert.equal(body.ship_attributes.lander_capacity, 4);
    assert.equal(body.ship_attributes.lander_tier, 2);
    const signed = app.jwt.verify(body.token).ship_attributes;
    assert.equal(signed.lander_capacity, 4);
    assert.equal(signed.lander_tier, 2);
    assert.equal(tierOf(await loadout(pilot), 'LANDER'), 2);

    // Tier 3 is the last tier: 7 + 3 = 10 of the Tier 2 hull's 11 points, for 6000 credits.
    const top = await upgrade(pilot, 'LANDER', 3);
    assert.equal(top.statusCode, 200);
    assert.equal(json(top).cost, 6000);
    assert.equal(json(top).ship_attributes.lander_capacity, 6);
    assert.equal(json(top).ship_attributes.lander_tier, 3);

    // There is no lander tier 4 or 5: refused before anything is charged or changed.
    const balance = await credits(pilot);
    for (const tier of [4, 5]) {
      const past = await upgrade(pilot, 'LANDER', tier);
      assert.equal(past.statusCode, 400, `${tier}`);
      assert.equal(json(past).code, 'tier_above_component_max');
      assert.equal(json(past).maxTier, 3);
    }
    assert.equal(await credits(pilot), balance);
    assert.equal(tierOf(await loadout(pilot), 'LANDER'), 3);
    const again = await upgrade(pilot, 'LANDER', 3);
    assert.equal(again.statusCode, 400);
    assert.match(json(again).error, /already at tier 3/);
    // The other components keep their five tiers.
    assert.equal((await upgrade(pilot, 'HULL', 5)).statusCode, 200);
  });

  test('a ship with no lander row cannot buy a lander past the hull budget', async () => {
    const pilot = await newPilot('LegacyLander');
    await setCredits(pilot, 100_000);
    await loadout(pilot); // the default ship is created lazily
    const ship = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id } });
    await app.prisma.shipComponentRecord.deleteMany({ where: { spaceshipId: ship.id, type: 'LANDER' } });
    // A Tier 2 hull (the lowest that may fit a lander) with its 11 budget points already spent.
    await app.prisma.shipComponentRecord.update({ where: { spaceshipId_type: { spaceshipId: ship.id, type: 'HULL' } }, data: { tier: 2 } });
    await app.prisma.shipComponentRecord.update({ where: { spaceshipId_type: { spaceshipId: ship.id, type: 'RADAR' } }, data: { tier: 5 } });
    const res = await upgrade(pilot, 'LANDER', 1);
    assert.equal(res.statusCode, 400);
    assert.match(json(res).error, /exceeds Hull Tier 2 budget of 11 points \(requested: 12\)/);
  });

  test('hull_tier 1 to 5 appears in the token, and upgrade reissues carry the new tier', async () => {
    const pilot = await newPilot('HullTier');
    await setCredits(pilot, 100_000);
    for (let tier = 2; tier <= 5; tier++) {
      const up = await upgrade(pilot, 'HULL', tier);
      assert.equal(up.statusCode, 200);
      const body = json(up);
      assert.equal(body.ship_attributes.hull_tier, tier);
      assert.equal(app.jwt.verify(body.token).ship_attributes.hull_tier, tier);
    }
    const current = await call(pilot, 'GET', '/ship/loadout');
    assert.equal(json(current).ship_attributes.hull_tier, 5);
  });

  test('a new ship has no passengers aboard, in the loadout and in the token', async () => {
    const pilot = await newPilot('NoPax');
    assert.equal(app.jwt.verify(pilot.token).ship_attributes.passengers_aboard, 0);
    const lo = await loadout(pilot);
    assert.equal(lo.ship_attributes.passengers_aboard, 0);
    assert.equal(
      (await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id } })).passengersAboard,
      0
    );
  });

  test('persisted passengers_aboard is in the loadout, the login token and upgrade tokens', async () => {
    const pilot = await newPilot('Pax');
    await setCredits(pilot, 100_000);
    await loadout(pilot);
    await app.prisma.spaceship.updateMany({ where: { playerId: pilot.id }, data: { passengersAboard: 2 } });
    assert.equal((await loadout(pilot)).ship_attributes.passengers_aboard, 2);

    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: attestationHeaders,
      payload: { email: pilot.email, password: PASSWORD, deviceId: 'login-test-device-id' }
    });
    assert.equal(app.jwt.verify(json(login).token).ship_attributes.passengers_aboard, 2);

    assert.equal((await upgrade(pilot, 'HULL', 2)).statusCode, 200); // Tier 1 hull budget is full
    const up = json(await upgrade(pilot, 'RADAR', 2));
    assert.equal(up.ship_attributes.passengers_aboard, 2);
    assert.equal(app.jwt.verify(up.token).ship_attributes.passengers_aboard, 2);
  });

  test('a count above the passenger capacity is clamped in the loadout and persisted by a component change', async () => {
    const pilot = await newPilot('PaxClamp');
    await setCredits(pilot, 100_000);
    await loadout(pilot);
    // Capacity is 3 at life support Tier 1; 40 is the state left behind if capacity ever drops.
    await app.prisma.spaceship.updateMany({ where: { playerId: pilot.id }, data: { passengersAboard: 40 } });
    assert.equal((await loadout(pilot)).ship_attributes.passengers_aboard, 3);
    // The loadout only clamps what it reports; the stored count is untouched until a component changes.
    assert.equal((await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id } })).passengersAboard, 40);

    assert.equal((await upgrade(pilot, 'HULL', 2)).statusCode, 200); // Tier 1 hull budget is full
    const up = json(await upgrade(pilot, 'RADAR', 2));
    assert.equal(up.ship_attributes.passengers_aboard, 3);
    assert.equal(app.jwt.verify(up.token).ship_attributes.passengers_aboard, 3);
    const stored = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id } });
    assert.equal(stored.passengersAboard, 3);
  });

  test('POST /ship/dev/passengers sets the count within capacity and reissues the token', async () => {
    const pilot = await newPilot('DevPax');
    await setCredits(pilot, 100_000);
    const set = (n) => call(pilot, 'POST', '/ship/dev/passengers', { passengersAboard: n });

    const ok = await set(3);
    assert.equal(ok.statusCode, 200);
    assert.equal(json(ok).ship_attributes.passengers_aboard, 3);
    assert.equal(app.jwt.verify(json(ok).token).ship_attributes.passengers_aboard, 3);
    assert.equal((await loadout(pilot)).ship_attributes.passengers_aboard, 3);

    const over = await set(4);
    assert.equal(over.statusCode, 400);
    assert.equal(json(over).code, 'passengers_exceed_capacity');
    assert.equal((await loadout(pilot)).ship_attributes.passengers_aboard, 3);

    assert.equal((await set(-1)).statusCode, 400);
    assert.equal((await set(1.5)).statusCode, 400);
    assert.equal((await call(pilot, 'POST', '/ship/dev/passengers', {})).statusCode, 400);

    // Capacity grows with life support, so a larger count becomes valid.
    assert.equal((await upgrade(pilot, 'HULL', 2)).statusCode, 200);
    assert.equal((await upgrade(pilot, 'LIFE_SUPPORT', 2)).statusCode, 200);
    assert.equal(json(await set(5)).ship_attributes.passengers_aboard, 5);
    assert.equal(json(await set(0)).ship_attributes.passengers_aboard, 0);

    const anon = await app.inject({ method: 'POST', url: '/ship/dev/passengers', payload: { passengersAboard: 1 } });
    assert.equal(anon.statusCode, 401);
  });

  test('POST /ship/dev/passengers is not registered in production', async () => {
    const buildShipApp = async (opts) => {
      const server = Fastify();
      await server.register(prismaPlugin);
      await server.register(securityPlugin, { keysDir });
      await server.register(claimKeyPlugin);
      await server.register(shipRoutes, { prefix: '/ship', ...opts });
      await server.ready();
      return server;
    };
    const pilot = await newPilot('ProdPax');
    const send = (server) => server.inject({
      method: 'POST',
      url: '/ship/dev/passengers',
      headers: pilot.headers,
      payload: { passengersAboard: 1 }
    });

    // No override: the gate reads NODE_ENV when the routes register, as it does at startup.
    const nodeEnv = env.NODE_ENV;
    let production;
    let enabled;
    try {
      env.NODE_ENV = 'production';
      production = await buildShipApp({});
      env.NODE_ENV = 'test';
      enabled = await buildShipApp({});
    } finally {
      env.NODE_ENV = nodeEnv;
    }
    try {
      assert.equal((await send(production)).statusCode, 404);
      assert.equal((await send(enabled)).statusCode, 200);
    } finally {
      await production?.close();
      await enabled?.close();
    }
  });

  test('the dev passenger route is enabled by default everywhere but production', () => {
    assert.equal(devPassengersEnabled('production'), false);
    assert.equal(devPassengersEnabled('development'), true);
    assert.equal(devPassengersEnabled('test'), true);
  });

  test('GET /ship/loadout creates one default ship per pilot, even under concurrency', async () => {
    const pilot = await newPilot('Loadout');
    assert.equal((await app.inject({ method: 'GET', url: '/ship/loadout' })).statusCode, 401);

    const results = await Promise.all([1, 2, 3, 4].map(() => call(pilot, 'GET', '/ship/loadout')));
    for (const res of results) assert.equal(res.statusCode, 200);
    assert.equal(new Set(results.map((r) => json(r).ship_id)).size, 1);
    assert.equal(await app.prisma.spaceship.count({ where: { playerId: pilot.id } }), 1);

    const lo = json(results[0]);
    assert.equal(lo.components.length, 13);
    const tierOneTypes = ['HULL', 'RADAR', 'ENGINES', 'ENERGY', 'LIFE_SUPPORT', 'SENSORS', 'CARGO', 'HARVESTER'];
    for (const c of lo.components) assert.equal(c.tier, tierOneTypes.includes(c.type) ? 1 : 0, `${c.type} default tier`);
    assert.equal(lo.ship_attributes.max_hull_hp, 100);
  });

  test('POST /ship/upgrade charges credits, persists the tier and reissues the token', async () => {
    const pilot = await newPilot('Upgrader');
    await setCredits(pilot, 100_000);

    const hullCost = upgradeCost(1, 3);
    const up = await upgrade(pilot, 'HULL', 3);
    assert.equal(up.statusCode, 200);
    const body = json(up);
    assert.equal(body.ship_attributes.max_hull_hp, 500);
    assert.equal(body.cost, hullCost);
    assert.equal(body.credits, 100_000 - hullCost);
    const reissued = app.jwt.verify(body.token);
    assert.equal(reissued.sub, pilot.id);
    assert.equal(reissued.ship_attributes.max_hull_hp, 500);
    assert.equal(reissued.mock, undefined);
    assert.equal(await credits(pilot), 100_000 - hullCost);
    assert.equal(tierOf(await loadout(pilot), 'HULL'), 3);

    const radarUp = json(await upgrade(pilot, 'RADAR', 3));
    assert.equal(radarUp.ship_attributes.identification_range_m, 700);
    assert.equal(radarUp.cost, upgradeCost(1, 3));
    assert.equal(app.jwt.verify(radarUp.token).ship_attributes.identification_range_m, 700);

    // An unequipped optional component is priced from tier 0.
    const stealthUp = json(await upgrade(pilot, 'STEALTH', 4));
    assert.equal(stealthUp.ship_attributes.signature_dissipation_rate, 1.8);
    assert.equal(stealthUp.cost, upgradeCost(0, 4));
    assert.equal(await credits(pilot), 100_000 - hullCost - upgradeCost(1, 3) - upgradeCost(0, 4));

    for (const [componentType, targetTier] of [['HULL', 6], ['HULL', 0], ['BOGUS', 2], ['HULL', 2]]) {
      assert.equal((await upgrade(pilot, componentType, targetTier)).statusCode, 400);
    }
  });

  test('POST /ship/upgrade without enough credits is refused and changes nothing', async () => {
    const pilot = await newPilot('Broke');
    const cost = upgradeCost(1, 2);
    assert.equal(await credits(pilot), 0);

    let res = await upgrade(pilot, 'HULL', 2);
    assert.equal(res.statusCode, 402);
    assert.deepEqual(json(res), {
      error: `Insufficient credits: upgrade costs ${cost}, balance is 0.`, cost, credits: 0
    });
    assert.equal(tierOf(await loadout(pilot), 'HULL'), 1);

    await setCredits(pilot, cost - 1);
    assert.equal((await upgrade(pilot, 'HULL', 2)).statusCode, 402);
    assert.equal(await credits(pilot), cost - 1);

    await setCredits(pilot, cost);
    res = await upgrade(pilot, 'HULL', 2);
    assert.equal(res.statusCode, 200);
    assert.equal(await credits(pilot), 0);
    assert.equal(tierOf(await loadout(pilot), 'HULL'), 2);
  });

  test('rejected upgrades (budget, already at tier) are not charged', async () => {
    const pilot = await newPilot('NoCharge');
    await setCredits(pilot, 50_000);
    await loadout(pilot);

    assert.equal((await upgrade(pilot, 'RADAR', 2)).statusCode, 400); // over the Hull Tier 1 budget
    assert.equal((await upgrade(pilot, 'HULL', 1)).statusCode, 400); // already at tier 1
    assert.equal(await credits(pilot), 50_000);
  });

  test('concurrent upgrades cannot spend the same credits twice', async () => {
    const pilot = await newPilot('DoubleSpend');
    await loadout(pilot);
    await setCredits(pilot, upgradeCost(1, 2)); // enough for exactly one hull upgrade
    const results = await Promise.all([1, 2, 3].map(() => upgrade(pilot, 'HULL', 2)));
    assert.equal(results.filter((r) => r.statusCode === 200).length, 1);
    assert.equal(await credits(pilot), 0);
    assert.equal(tierOf(await loadout(pilot), 'HULL'), 2);
  });

  test('POST /ship/upgrade enforces hull budget and essential/optional tier 0 rules', async () => {
    const pilot = await newPilot('Budget');
    await setCredits(pilot, 100_000);

    // Default loadout uses exactly the Hull Tier 1 budget (7 points); any further
    // subsystem upgrade without first raising the hull tier must be rejected.
    const overBudget = await upgrade(pilot, 'RADAR', 2);
    assert.equal(overBudget.statusCode, 400);
    assert.match(json(overBudget).error, /Hull Tier 1 budget of 7 points/);

    // Essential components cannot be unequipped.
    const essentialToZero = await upgrade(pilot, 'LIFE_SUPPORT', 0);
    assert.equal(essentialToZero.statusCode, 400);
    assert.match(json(essentialToZero).error, /essential component and cannot be unequipped/);

    // Optional components may be explicitly set to Tier 0 (they already default there).
    const shieldsAlreadyZero = await upgrade(pilot, 'SHIELDS', 0);
    assert.equal(shieldsAlreadyZero.statusCode, 400);
    assert.match(json(shieldsAlreadyZero).error, /already at tier 0/);

    // Raising the hull tier first grows the budget so the same subsystem upgrade now fits.
    assert.equal((await upgrade(pilot, 'HULL', 2)).statusCode, 200);
    assert.equal((await upgrade(pilot, 'RADAR', 2)).statusCode, 200);

    // Equipping an optional component to a non-zero tier now consumes budget, and is permitted.
    const shieldsUp = await upgrade(pilot, 'SHIELDS', 1);
    assert.equal(shieldsUp.statusCode, 200);
    assert.equal(json(shieldsUp).ship_attributes.max_shield_hp, 50);
    // The response schema keeps both energy draws.
    assert.equal(json(shieldsUp).ship_attributes.shield_energy_draw, 0);
    assert.equal(json(shieldsUp).ship_attributes.weapon_energy_draw, 0);
  });
});

describe('cargo capacity matrix', () => {
  test('maps every cargo tier to its capacity', () => {
    [20.0, 40.0, 80.0, 160.0, 320.0].forEach((cap, i) => {
      assert.equal(computeShipAttributes([{ type: 'CARGO', tier: i + 1 }]).cargo_capacity_m3, cap);
    });
  });
});
