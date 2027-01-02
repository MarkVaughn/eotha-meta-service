import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { app, call, closeApp, json, newPilot } from './helpers.js';
import { LEGACY_DOCTRINES, LEVEL_XP, TOTAL_TRAITS_DEFINED, TRAITS } from '../src/config/captain.js';
import {
  COMPONENT_TYPES, HULL_BUDGETS, LANDER_TIER_UPGRADE_COST, TIER_TABLE, TIER_UPGRADE_COST, ZERO_TIER_OVERRIDES, BASE_ATTRIBUTES, upgradeCost
} from '../src/config/components.js';
import { CLASS_ORDERS, COMBAT_ORDER_ID } from '../src/config/combat.js';
import { CREW_CLASSES, CREW_CLASS_IDS, QUIRKS, QUIRK_IDS, QUIRK_WEIGHT_TOTAL } from '../src/config/crew.js';
import { PILOT_QUIRKS } from '../src/config/pilot-quirks.js';
import { QUALITY_BASE_ATTRIBUTE_MULTS, QUALITY_EFFECTIVENESS, QUALITY_PRICE_MULT, QUALITY_TIER_ATTRIBUTES, STANDING_BANDS, STANDING_DISCOUNT, standingBand } from '../src/config/outfitting.js';
import { PORTRAIT_OPTIONS } from '../src/config/pilot.js';
import { MINING_PERMIT_COSTS, STANDING_TIERS, miningPermitCost, standingTier } from '../src/config/regulation.js';
import { computeCombatClaim } from '../src/lib/combat-orders.js';
import { CATALOG, buildCatalog, canonicalJson, catalogContent, catalogHash, etagMatches } from '../src/lib/catalog.js';

before(async () => { await app.ready(); });
after(closeApp);

const CATALOG_URL = '/game/catalog';

// The hash a client can check the answer against, worked out here on its own: SHA-256 of the answer without its hash,
// every object's keys in sorted order, no whitespace.
function expectedHash(body) {
  const { hash, ...rest } = body;
  const text = (value) => {
    if (Array.isArray(value)) return `[${value.map(text).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${text(value[key])}`).join(',')}}`;
    return JSON.stringify(value);
  };
  return createHash('sha256').update(text(rest)).digest('hex');
}

describe('GET /game/catalog', () => {
  let pilot;
  let res;
  let body;
  before(async () => {
    // No docked receipt and no credits: the catalog is not a docked service.
    pilot = await newPilot('Catalog');
    res = await call(pilot, 'GET', CATALOG_URL);
    body = json(res);
  });

  test('needs a login', async () => {
    const anonymous = await app.inject({ method: 'GET', url: CATALOG_URL });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(res.statusCode, 200, res.body);
  });

  test('is a route that asks for no docked receipt', () => {
    assert.ok(app.dockedRoutes.some((route) => route.method === 'GET' && route.url === CATALOG_URL && route.docked === 'none'));
  });

  test('answers every table the service builds, none dropped by the response schema', () => {
    assert.deepEqual(body, buildCatalog());
    assert.deepEqual(Object.keys(body).sort(), ['captain', 'combat', 'crew', 'factions', 'hash', 'portrait', 'schemaVersion', 'ship']);
    assert.deepEqual(CATALOG, buildCatalog());
  });

  test('has the ship prices and derived-stat inputs of the config', () => {
    const { ship } = body;
    assert.deepEqual(ship.componentTypes, COMPONENT_TYPES);
    assert.deepEqual(ship.tierUpgradeCost, TIER_UPGRADE_COST);
    assert.deepEqual(ship.landerTierUpgradeCost, LANDER_TIER_UPGRADE_COST);
    assert.deepEqual(ship.tierTable, TIER_TABLE);
    assert.deepEqual(ship.hullBudgets, HULL_BUDGETS);
    assert.deepEqual(ship.hullStandingRequirement, { hullTier: 5, minStanding: 150 });
    assert.deepEqual(ship.partStandingRequirement, { tier: 5, minStanding: 150 });
    assert.deepEqual(ship.zeroTierOverrides, ZERO_TIER_OVERRIDES);
    assert.deepEqual(ship.baseAttributes, BASE_ATTRIBUTES);
    assert.deepEqual(ship.quality.priceMult, QUALITY_PRICE_MULT);
    assert.deepEqual(ship.quality.effectiveness, QUALITY_EFFECTIVENESS);
    assert.deepEqual(ship.quality.tierAttributes, QUALITY_TIER_ATTRIBUTES);
    assert.deepEqual(ship.quality.baseAttributeMults, QUALITY_BASE_ATTRIBUTE_MULTS);
    assert.deepEqual(ship.quality.unsoldGrades.LANDER, ['CHEAP', 'EXOTIC']);
    assert.deepEqual(ship.quality.unsoldGrades.HULL, ['EXOTIC']);
    assert.deepEqual(Object.keys(ship.tierTable).sort(), [...COMPONENT_TYPES].filter((type) => TIER_TABLE[type]).sort());
  });

  test('prices a part as the service does, from the tables it answers', () => {
    const { ship } = body;
    for (const type of COMPONENT_TYPES) {
      const table = type === 'LANDER' ? ship.landerTierUpgradeCost : ship.tierUpgradeCost;
      for (let from = 0; from <= ship.maxTierByType[type]; from++) {
        for (let to = from; to <= ship.maxTierByType[type]; to++) {
          let cost = 0;
          for (let tier = from + 1; tier <= to; tier++) cost += table[tier];
          assert.equal(cost, upgradeCost(from, to, type), `${type} ${from} to ${to}`);
        }
      }
    }
  });

  test('has the captain trait catalog of the config', () => {
    const { captain } = body;
    assert.equal(captain.traits.length, TOTAL_TRAITS_DEFINED);
    assert.deepEqual(captain.traits, Object.values(TRAITS));
    assert.deepEqual(captain.legacyDoctrines, Object.values(LEGACY_DOCTRINES));
    assert.deepEqual(captain.levelXp, LEVEL_XP);
    assert.ok(captain.traits.some((trait) => Object.keys(trait.ship).length > 0 && trait.hullBudgetBonus === 0));
    assert.ok(captain.traits.some((trait) => trait.hullBudgetBonus > 0 && trait.crew.crewSlots > 0));
  });

  test('has the crew classes and quirks of the config, effects included', () => {
    const { crew } = body;
    assert.deepEqual(crew.classes.map((c) => c.id), CREW_CLASS_IDS);
    for (const entry of crew.classes) {
      const def = CREW_CLASSES[entry.id];
      assert.equal(entry.name, def.name);
      assert.deepEqual(entry.effects, def.effects);
      assert.deepEqual(entry.juryRigSlots, def.juryRigSlots);
      assert.deepEqual(entry.capabilities, def.capabilities.map(([bit, rank]) => ({ bit, rank })));
      assert.deepEqual(entry.resists, def.resists);
      assert.deepEqual(entry.perks, def.perks);
    }
    assert.deepEqual(crew.quirks.map((q) => q.id), QUIRK_IDS);
    assert.deepEqual(crew.morale.shorePay, { credits: { NOVICE: 5, ADEPT: 10, MASTER: 20 }, gain: 10, cap: 90, wealths: ['COMFORTABLE', 'THRIVING'] });
    assert.deepEqual(crew.quirks, Object.values(QUIRKS));
    assert.equal(crew.quirks.reduce((sum, quirk) => sum + quirk.weight, 0), QUIRK_WEIGHT_TOTAL);
    assert.deepEqual(crew.pilotQuirks, Object.entries(PILOT_QUIRKS).map(([id, quirk]) => ({ id, ...quirk })));
    // A quirk with a nested or boolean effect keeps it.
    assert.deepEqual(crew.quirks.find((q) => q.id === 'Q11').stat, [{ delta: 0.05, rank: 'MASTER' }]);
    assert.equal(crew.quirks.find((q) => q.id === 'Q09').zeroWhenDisgruntled, true);
  });

  test('has the length of a combat beat', () => {
    assert.equal(body.combat.beatSeconds, 4);
  });

  test('has every crew order with its cost by rank and its cooldown, as the combat claim signs them', () => {
    const { orders } = body.combat;
    assert.deepEqual(orders.map((o) => [o.crewClass, o.orderId]),
      Object.entries(CLASS_ORDERS).flatMap(([crewClass, ids]) => ids.map((id) => [crewClass, id])));
    assert.deepEqual(orders.find((o) => o.crewClass === 'GUNNER'), {
      orderId: COMBAT_ORDER_ID.PRECISION_VOLLEY, crewClass: 'GUNNER', energyCost: { NOVICE: 30, ADEPT: 40, MASTER: 50 }, cooldownBeats: 2
    });
    for (const { orderId, crewClass, energyCost, cooldownBeats } of orders) {
      for (const [rank, cost] of Object.entries(energyCost)) {
        const member = { id: 'm', crewClass, rank, quirkId: 'Q01', morale: 75, homeFactionId: 'independent' };
        const signed = computeCombatClaim({ crew: [member] }).orders.find((o) => o.order_id === orderId);
        assert.deepEqual([signed.energy_cost, signed.cooldown_beats], [cost, cooldownBeats], `${crewClass} ${rank} ${orderId}`);
      }
    }
  });

  test('has the faction standing bands of the config, the unbounded tier as null', () => {
    const { factions } = body;
    assert.deepEqual(factions.standingTiers.map((tier) => tier.id), STANDING_TIERS.map((tier) => tier.id));
    assert.equal(factions.standingTiers.at(-1).min, null);
    assert.deepEqual(factions.miningPermit.costs, MINING_PERMIT_COSTS);
    assert.deepEqual(factions.outfittingBands.discount, STANDING_DISCOUNT);
    assert.deepEqual(factions.outfittingBands.ids, Object.values(STANDING_BANDS));
    // A client that reads the tiers from the answer places every standing as the service does.
    const tierOf = (standing) => factions.standingTiers.find((tier) => tier.min === null || standing >= tier.min).id;
    for (const standing of [-1000, -750, -749, -500, -499, -150, -149, 0, 149, 150, 449, 450, 500, 799, 800, 1000]) {
      assert.equal(tierOf(standing), standingTier(standing), String(standing));
    }
    const { outfittingBands: bands } = factions;
    const bandOf = (standing, flyingColors) => {
      if (standing <= bands.hostileMaxStanding) return 'HOSTILE';
      if (standing <= bands.unfriendlyMaxStanding) return 'UNFRIENDLY';
      if (standing >= bands.paragonMinStanding) return 'PARAGON';
      if (flyingColors && standing >= bands.flyingColorsMinStanding) return 'FLYING_COLORS';
      if (standing >= bands.trustedMinStanding) return 'TRUSTED';
      return standing >= bands.friendlyMinStanding ? 'FRIENDLY' : 'NEUTRAL';
    };
    for (const standing of [-1000, -500, -499, -150, -149, 0, 149, 150, 449, 450, 499, 500, 799, 800, 1000]) {
      for (const flyingColors of [false, true]) assert.equal(bandOf(standing, flyingColors), standingBand(standing, { flyingColors }), `${standing} ${flyingColors}`);
      assert.equal(factions.miningPermit.costs[tierOf(standing)], miningPermitCost(standing, 'alpha', null), String(standing));
    }
  });

  test('has the portrait vocabulary of the config, in its order', () => {
    assert.deepEqual(body.portrait.options, PORTRAIT_OPTIONS);
    assert.deepEqual(Object.keys(body.portrait.options), Object.keys(PORTRAIT_OPTIONS));
    for (const [key, values] of Object.entries(PORTRAIT_OPTIONS)) assert.deepEqual(body.portrait.options[key], values, key);
  });

  test('carries a content hash a client can check, repeated on the entity tag', async () => {
    assert.match(body.hash, /^[0-9a-f]{64}$/);
    assert.equal(body.hash, expectedHash(body));
    assert.equal(body.hash, CATALOG.hash);
    assert.equal(res.headers.etag, `"${body.hash}"`);
    assert.equal(res.headers['cache-control'], 'private, no-cache');
    // Another request, from another pilot, is the same answer.
    const other = await newPilot('CatalogTwo');
    assert.equal((await call(other, 'GET', CATALOG_URL)).body, res.body);
  });

  describe('If-None-Match', () => {
    const ask = (ifNoneMatch) => app.inject({ method: 'GET', url: CATALOG_URL, headers: { ...pilot.headers, 'if-none-match': ifNoneMatch } });

    test('answers 304 with no body while the hash is the one the client holds', async () => {
      for (const header of [res.headers.etag, `W/${res.headers.etag}`, `"other", ${res.headers.etag}`, '*']) {
        const again = await ask(header);
        assert.equal(again.statusCode, 304, header);
        assert.equal(again.body, '', header);
        assert.equal(again.headers.etag, res.headers.etag, header);
      }
      assert.ok(app.swagger().paths[CATALOG_URL].get.responses['304'], 'the document does not declare the 304');
    });

    test('answers the whole catalog for a hash it does not hold, and for one without quotes', async () => {
      for (const header of ['"0000"', body.hash, `"${body.hash}0"`]) {
        const again = await ask(header);
        assert.equal(again.statusCode, 200, header);
        assert.deepEqual(json(again), body, header);
      }
    });

    test('still needs a login', async () => {
      const anonymous = await app.inject({ method: 'GET', url: CATALOG_URL, headers: { 'if-none-match': res.headers.etag } });
      assert.equal(anonymous.statusCode, 401);
    });
  });
});

describe('the catalog hash', () => {
  test('does not depend on key order and follows every value', () => {
    const content = catalogContent();
    const hash = catalogHash(content);
    assert.equal(catalogHash({ hash: 'ignored', ...content }), hash);
    const reversed = Object.fromEntries(Object.entries(content).reverse());
    assert.equal(catalogHash(reversed), hash);
    assert.equal(canonicalJson({ b: [1, { d: 1, c: 2 }], a: null }), '{"a":null,"b":[1,{"c":2,"d":1}]}');

    const changed = catalogContent();
    changed.ship.tierUpgradeCost['3'] += 1;
    assert.notEqual(catalogHash(changed), hash);
    const reordered = catalogContent();
    reordered.portrait.options.skin.reverse();
    assert.notEqual(catalogHash(reordered), hash);
  });

  test('matches an entity tag as a GET does', () => {
    assert.equal(etagMatches('"abc"', 'abc'), true);
    assert.equal(etagMatches('W/"abc"', 'abc'), true);
    assert.equal(etagMatches('"x" , "abc"', 'abc'), true);
    assert.equal(etagMatches('*', 'abc'), true);
    assert.equal(etagMatches('abc', 'abc'), false);
    assert.equal(etagMatches('"abcd"', 'abc'), false);
    assert.equal(etagMatches(undefined, 'abc'), false);
  });
});
