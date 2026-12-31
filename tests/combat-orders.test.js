// The session token's combat claims (src/lib/combat-orders.js, design 4.5, 7.2 and 8.3): the crew orders with their
// baked strength, the crew pool, the aggregates with the engine-restore multipliers, and the engines-offline countdown.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PASSWORD, addCrew, app, attestationHeaders, closeApp, json, newPilot } from './helpers.js';
import { CLASS_ORDERS, COMBAT_ORDER_ID, RESTORE_MULT_CEILING_MILLI, RESTORE_MULT_FLOOR_MILLI } from '../src/config/combat.js';
import { defaultComponents } from '../src/config/components.js';
import { CREW_CLASS_IDS, innateEffectId } from '../src/config/crew.js';
import env from '../src/config/env.js';
import { computeCombatClaim } from '../src/lib/combat-orders.js';
import { reissueToken } from '../src/lib/ship.js';

before(async () => { await app.ready(); });
after(closeApp);

const NOW = Date.parse('2026-12-05T12:00:00Z');
const HOUR = 3_600_000;
const Q = Object.freeze({
  GOOD_NATURED: 'Q01', QUICK_STUDY: 'Q03', COOL_HEADED: 'Q04', NERVOUS_TELL: 'Q08', EAGER: 'Q09', LAZY: 'Q10',
  AMBITIOUS: 'Q11', FLAKY: 'Q12', SPARTAN: 'Q14', PERFECTIONIST: 'Q15', LOYALIST: 'Q16'
});

// A crew row as activeCrewOf reads it. GOOD_NATURED moves no class modifier, so it stands in for "no quirk".
const member = (crewClass, overrides = {}) => ({
  id: randomUUID(), crewClass, rank: 'ADEPT', quirkId: Q.GOOD_NATURED, morale: 75, homeFactionId: 'independent',
  traumaUntil: null, detainedUntil: null, ...overrides
});
// The default Tier 1 loadout with `tiers` ({ TYPE: tier }) and `extra` ({ TYPE: { quality, healthPct } }) applied.
const components = (tiers = {}, extra = {}) => defaultComponents().map((c) => ({
  ...c, ...(tiers[c.type] !== undefined && { tier: tiers[c.type] }), ...extra[c.type]
}));
const claim = (crew, { tiers, extra, traits = [] } = {}) =>
  computeCombatClaim({ components: components(tiers, extra), crew, traits, nowMs: NOW });
const ordersOf = (crew, opts) => claim(crew, opts).orders;
const aggregatesOf = (crew, opts) => claim(crew, opts).aggregates;
const restoreOf = (crew, opts) => {
  const { engine_restore_mult_milli: withEngineer, engine_restore_no_eng_mult_milli: withoutEngineer, engineer_crew_id: engineerId } = aggregatesOf(crew, opts);
  return { withEngineer, withoutEngineer, engineerId };
};
const captain = (innateClass, quirkId = Q.GOOD_NATURED, innateRank = 'MASTER') =>
  innateEffectId({ innateClass, innateRank, quirkId, juryRigComponentTypes: [] });

describe('crew orders', () => {
  test('Battle Stations makes crew orders cheaper and lets a member give one from 40 morale', () => {
    const traits = ['C7_BATTLE_STATIONS'];
    const gunner = (overrides) => member('GUNNER', { morale: 40, ...overrides });
    assert.deepEqual(ordersOf([gunner()]), []);
    const [order] = ordersOf([gunner()], { traits });
    assert.deepEqual([order.energy_cost, order.strength_milli], [34, 600]); // an Adept's 40 x 0.85
    // The 15% comes off the cost rounded for the rank: a Novice's 30 x 0.85 = 25.5, a Master Engineer's 58 x 0.85 = 49.3.
    assert.equal(ordersOf([gunner({ rank: 'NOVICE' })], { traits })[0].energy_cost, 26);
    assert.equal(ordersOf([member('ENGINEER', { rank: 'MASTER' })], { traits })[0].energy_cost, 49);
    assert.deepEqual(ordersOf([gunner({ morale: 39 })], { traits }), []);
    // An EAGER member has no strength at all while Disgruntled.
    assert.deepEqual(ordersOf([gunner({ quirkId: Q.EAGER })], { traits }), []);
    // The other bonuses still take Nominal morale.
    const doctor = [member('DOCTOR', { morale: 40 })];
    assert.deepEqual(aggregatesOf(doctor, { traits }), aggregatesOf(doctor));
    // The ship's own decoy flare is no crew order.
    const [flare] = ordersOf([], { traits, tiers: { STEALTH: 3 } });
    assert.deepEqual(flare, ordersOf([], { tiers: { STEALTH: 3 } })[0]);
  });

  test('every live class maps to its order', () => {
    assert.equal(CREW_CLASS_IDS.length, 11);
    const expected = {
      GUNNER: [1], ENGINEER: [2], PILOT: [3], NAVIGATOR: [4], SCIENCE: [5], DOCTOR: [6], CHEF: [7], COMMS_OFFICER: [8],
      DIPLOMAT: [9], SMUGGLER: [9, 10], QUARTERMASTER: [11]
    };
    assert.deepEqual(Object.keys(CLASS_ORDERS).sort(), [...CREW_CLASS_IDS].sort());
    for (const crewClass of CREW_CLASS_IDS) {
      const crew = member(crewClass);
      const orders = ordersOf([crew]);
      assert.deepEqual(orders.map((o) => o.order_id), expected[crewClass], crewClass);
      for (const o of orders) {
        assert.equal(o.crew_id, crew.id);
        assert.equal(o.strength_milli, 1000, crewClass);
        assert.equal(o.reliability_bp, 10_000);
        assert.equal('refuse_faction' in o || 'bonus_faction' in o, false);
      }
    }
  });

  test('each order carries its energy cost and cooldown', () => {
    const crew = CREW_CLASS_IDS.filter((c) => c !== 'DIPLOMAT').map((c) => member(c));
    const table = Object.fromEntries(ordersOf(crew).map((o) => [o.order_id, [o.energy_cost, o.cooldown_beats]]));
    assert.deepEqual(table, {
      1: [40, 2], 2: [47, 2], 3: [33, 2], 4: [27, 2], 5: [33, 2], 6: [20, 2], 7: [13, 3], 8: [40, 2], 9: [20, 3], 10: [40, 3], 11: [13, 3]
    });
  });

  test('an order costs more from a higher rank', () => {
    const costs = (crewClass) => ['NOVICE', 'ADEPT', 'MASTER'].map((rank) => ordersOf([member(crewClass, { rank })])[0].energy_cost);
    assert.deepEqual(costs('GUNNER'), [30, 40, 50]);
    assert.deepEqual(costs('ENGINEER'), [35, 47, 58]);
    assert.deepEqual(costs('CHEF'), [10, 13, 17]);
  });

  test('strength is 1000 x rank x (morale band + quirk class terms)', () => {
    const strength = (overrides) => ordersOf([member('GUNNER', overrides)])[0].strength_milli;
    assert.equal(strength({ rank: 'NOVICE' }), 750);
    assert.equal(strength({ rank: 'ADEPT' }), 1000);
    assert.equal(strength({ rank: 'MASTER' }), 1350);
    // Inspired from 85: 1350 x 1.15 = 1552.5.
    assert.equal(strength({ rank: 'MASTER', morale: 85 }), 1553);
    assert.equal(strength({ rank: 'NOVICE', morale: 90 }), 863);
    assert.equal(strength({ quirkId: Q.EAGER }), 1100);
    assert.equal(strength({ quirkId: Q.LAZY }), 900);
    assert.equal(strength({ quirkId: Q.COOL_HEADED }), 1030);
    assert.equal(strength({ quirkId: Q.AMBITIOUS }), 1000);
    assert.equal(strength({ quirkId: Q.AMBITIOUS, rank: 'MASTER' }), 1418);
    // A PERFECTIONIST is Inspired only from 88, and then gets its +0.12 too.
    assert.equal(strength({ quirkId: Q.PERFECTIONIST, morale: 87 }), 1000);
    assert.equal(strength({ quirkId: Q.PERFECTIONIST, morale: 88 }), 1270);
    assert.equal(strength({ morale: 50 }), 1000);
  });

  test('Disgruntled, Mutinous, resigned, traumatized and detained crew give no orders', () => {
    for (const overrides of [
      { morale: 49 }, { morale: 24 }, { morale: 0 },
      { traumaUntil: new Date(NOW + HOUR) },
      { detained: true, detainedUntil: new Date(NOW + HOUR) }
    ]) {
      assert.deepEqual(ordersOf([member('GUNNER', overrides)]), [], JSON.stringify(overrides));
    }
    // A trauma that has passed no longer counts.
    assert.equal(ordersOf([member('GUNNER', { traumaUntil: new Date(NOW - 1) })]).length, 1);
  });

  test('the Flying Colors shift moves a member across the Nominal line', () => {
    assert.equal(ordersOf([member('GUNNER', { morale: 45, colorsMoraleShift: 10 })]).length, 1);
    assert.deepEqual(ordersOf([member('GUNNER', { morale: 55, colorsMoraleShift: -10 })]), []);
  });

  test('a FLAKY member below 85 morale succeeds 85% of the time', () => {
    const reliability = (morale) => ordersOf([member('PILOT', { quirkId: Q.FLAKY, morale })])[0].reliability_bp;
    assert.equal(reliability(84), 8500);
    assert.equal(reliability(50), 8500);
    assert.equal(reliability(85), 10_000);
    assert.equal(ordersOf([member('PILOT', { morale: 60 })])[0].reliability_bp, 10_000);
  });

  test('a LOYALIST refuses its home faction and fights the rival harder', () => {
    const [alpha] = ordersOf([member('GUNNER', { quirkId: Q.LOYALIST, homeFactionId: 'alpha' })]);
    assert.equal(alpha.refuse_faction, 'alpha');
    assert.equal(alpha.bonus_faction, 'beta');
    assert.equal(alpha.strength_milli, 1000);
    assert.equal(alpha.bonus_strength_milli, 1150);
    const [beta] = ordersOf([member('GUNNER', { quirkId: Q.LOYALIST, homeFactionId: 'beta', rank: 'MASTER', morale: 90 })]);
    assert.deepEqual([beta.refuse_faction, beta.bonus_faction, beta.strength_milli, beta.bonus_strength_milli], ['beta', 'alpha', 1553, 1755]);
    // gamma has no rival; an independent loyalist has no great faction to refuse.
    const [gamma] = ordersOf([member('GUNNER', { quirkId: Q.LOYALIST, homeFactionId: 'gamma' })]);
    assert.equal(gamma.refuse_faction, 'gamma');
    assert.equal('bonus_faction' in gamma || 'bonus_strength_milli' in gamma, false);
    const [independent] = ordersOf([member('GUNNER', { quirkId: Q.LOYALIST, homeFactionId: 'independent' })]);
    assert.equal('refuse_faction' in independent || 'bonus_faction' in independent, false);
  });

  test('an order two members grant is given once, by the stronger', () => {
    const diplomat = member('DIPLOMAT', { rank: 'NOVICE' });
    const smuggler = member('SMUGGLER', { rank: 'MASTER' });
    const orders = ordersOf([diplomat, smuggler]);
    assert.deepEqual(orders.map((o) => [o.order_id, o.crew_id]), [
      [COMBAT_ORDER_ID.PARLEY_STANDDOWN, smuggler.id], [COMBAT_ORDER_ID.DECOY_FLARE, smuggler.id]
    ]);
    // On a tie the one hired first keeps it.
    const first = member('DIPLOMAT');
    assert.equal(ordersOf([first, member('SMUGGLER')]).find((o) => o.order_id === COMBAT_ORDER_ID.PARLEY_STANDDOWN).crew_id, first.id);
  });

  test('a working STEALTH T3 hull carries its own decoy flare unless a Smuggler\'s is better', () => {
    assert.deepEqual(ordersOf([], { tiers: { STEALTH: 3 } }), [{
      order_id: COMBAT_ORDER_ID.DECOY_FLARE, crew_id: '', strength_milli: 1000, cooldown_beats: 3, energy_cost: 30, reliability_bp: 10_000
    }]);
    assert.deepEqual(ordersOf([], { tiers: { STEALTH: 2 } }), []);
    assert.deepEqual(ordersOf([], { tiers: { STEALTH: 5 }, extra: { STEALTH: { healthPct: 40 } } }), []);
    const flareOf = (crew) => ordersOf(crew, { tiers: { STEALTH: 3 } }).find((o) => o.order_id === COMBAT_ORDER_ID.DECOY_FLARE);
    const flareBy = (overrides) => {
      const flare = flareOf([member('SMUGGLER', overrides)]);
      return [flare.crew_id === '' ? 'ship' : 'smuggler', flare.energy_cost];
    };
    // An Adept's is only as strong and costs more, so the ship's is used; the Smuggler keeps the parley.
    const smuggler = member('SMUGGLER');
    assert.deepEqual(ordersOf([smuggler], { tiers: { STEALTH: 3 } }).map((o) => [o.order_id, o.crew_id, o.energy_cost]), [
      [COMBAT_ORDER_ID.PARLEY_STANDDOWN, smuggler.id, 20], [COMBAT_ORDER_ID.DECOY_FLARE, '', 30]
    ]);
    // Without the stealth unit the Adept's is the only one.
    const alone = ordersOf([smuggler]).find((o) => o.order_id === COMBAT_ORDER_ID.DECOY_FLARE);
    assert.deepEqual([alone.crew_id, alone.energy_cost], [smuggler.id, 40]);
    // A LOYALIST's rival bonus keeps it on a tie, with its refusal; without a rival there is no bonus to keep.
    const loyalist = flareOf([member('SMUGGLER', { quirkId: Q.LOYALIST, homeFactionId: 'alpha' })]);
    assert.deepEqual([loyalist.refuse_faction, loyalist.bonus_faction, loyalist.bonus_strength_milli, loyalist.energy_cost], ['alpha', 'beta', 1150, 40]);
    assert.deepEqual(flareBy({ quirkId: Q.LOYALIST, homeFactionId: 'gamma' }), ['ship', 30]);
    assert.deepEqual(flareBy({ rank: 'MASTER' }), ['smuggler', 50]);
    assert.deepEqual(flareBy({ rank: 'NOVICE' }), ['ship', 30]);
  });
});

describe('crew pool', () => {
  test('lists every member aboard, with the quirks that resist injury', () => {
    const cool = member('PILOT', { quirkId: Q.COOL_HEADED });
    const spartan = member('CHEF', { quirkId: Q.SPARTAN, morale: 30 });
    const hurt = member('DOCTOR', { traumaUntil: new Date(NOW + HOUR) });
    const held = member('GUNNER', { detained: true });
    assert.deepEqual(claim([cool, spartan, hurt, held]).crew_pool, [
      { crew_id: cool.id, trauma_resist_bp: 3000 },
      { crew_id: spartan.id, trauma_resist_bp: 2000 },
      { crew_id: hurt.id }
    ]);
  });
});

describe('aggregates', () => {
  test('a bare Tier 1 ship fights at the baseline', () => {
    assert.deepEqual(aggregatesOf([]), {
      max_orders_per_beat: 1,
      disengage_beat_delta: 0,
      intent_reveal_tier: 0,
      cargo_protection_bp: 0,
      trauma_chance_mult_milli: 1000,
      wear_mult_milli: 1000,
      sentinel_response_mult_milli: 1000,
      first_strike_bonus_bp: 0,
      engine_restore_mult_milli: 1000,
      engine_restore_no_eng_mult_milli: 1000,
      quality_wear_mult_milli: { HULL: 1000, ENGINES: 1000, ENERGY: 1000, RADAR: 1000, SENSORS: 1000, CARGO: 1000 }
    });
  });

  test('Break Turn and Firing Solution each sign their number, with no crew needed', () => {
    const signed = (traits) => {
      const { evasive_damage_cut_bp: cut = 0, opening_damage_bonus_bp: bonus = 0 } = aggregatesOf([], { traits });
      return [cut, bonus];
    };
    assert.deepEqual(signed(['H7_BREAK_TURN']), [1500, 0]);
    assert.deepEqual(signed(['S7_FIRING_SOLUTION']), [0, 1500]);
    assert.deepEqual(signed(['H7_BREAK_TURN', 'S7_FIRING_SOLUTION']), [1500, 1500]);
  });

  test('two orders a beat from Hull Tier 3', () => {
    assert.equal(aggregatesOf([], { tiers: { HULL: 2 } }).max_orders_per_beat, 1);
    assert.equal(aggregatesOf([], { tiers: { HULL: 3 } }).max_orders_per_beat, 2);
    assert.equal(aggregatesOf([], { tiers: { HULL: 5 } }).max_orders_per_beat, 2);
  });

  test('intent reveal from the radar or a Navigator or Science officer', () => {
    const reveal = (crew, tiers, extra) => aggregatesOf(crew, { tiers, extra }).intent_reveal_tier;
    assert.deepEqual([1, 2, 3, 4, 5].map((RADAR) => reveal([], { RADAR })), [0, 1, 1, 2, 2]);
    assert.equal(reveal([], { RADAR: 4 }, { RADAR: { healthPct: 30 } }), 0);
    assert.equal(reveal([member('NAVIGATOR', { rank: 'NOVICE' })]), 1);
    assert.equal(reveal([member('SCIENCE', { rank: 'ADEPT' })]), 2);
    assert.equal(reveal([member('SCIENCE', { morale: 40 })]), 0);
  });

  test('an Adept or better Pilot breaks off a beat sooner', () => {
    assert.equal(aggregatesOf([member('PILOT', { rank: 'NOVICE' })]).disengage_beat_delta, 0);
    assert.equal(aggregatesOf([member('PILOT', { rank: 'ADEPT' })]).disengage_beat_delta, -1);
    assert.equal(aggregatesOf([member('PILOT', { rank: 'MASTER', traumaUntil: new Date(NOW + HOUR) })]).disengage_beat_delta, 0);
  });

  test('class bonuses scale with the morale band', () => {
    const quartermaster = aggregatesOf([member('QUARTERMASTER')], { tiers: { CARGO: 4 } });
    assert.equal(quartermaster.cargo_protection_bp, 3500);
    assert.equal(aggregatesOf([member('QUARTERMASTER', { rank: 'MASTER', morale: 90 })]).cargo_protection_bp, 4025);
    assert.equal(aggregatesOf([], { tiers: { CARGO: 4 }, extra: { CARGO: { healthPct: 20 } } }).cargo_protection_bp, 0);
    assert.equal(aggregatesOf([member('DOCTOR', { rank: 'MASTER' })]).trauma_chance_mult_milli, 500);
    assert.equal(aggregatesOf([member('DOCTOR', { rank: 'MASTER', morale: 95 })]).trauma_chance_mult_milli, 425);
    assert.equal(aggregatesOf([member('ENGINEER', { rank: 'MASTER' })]).wear_mult_milli, 700);
    assert.equal(aggregatesOf([member('COMMS_OFFICER')]).sentinel_response_mult_milli, 750);
    assert.equal(aggregatesOf([member('SMUGGLER', { rank: 'NOVICE' })]).first_strike_bonus_bp, 800);
    assert.equal(aggregatesOf([member('SMUGGLER', { rank: 'MASTER', morale: 90 })]).first_strike_bonus_bp, 2300);
    // A Disgruntled member adds nothing.
    assert.equal(aggregatesOf([member('DOCTOR', { morale: 40 })]).trauma_chance_mult_milli, 1000);
  });

  test('any NERVOUS_TELL aboard leaks the stance', () => {
    assert.equal(aggregatesOf([member('CHEF', { quirkId: Q.NERVOUS_TELL, morale: 30 })]).enemy_stance_leak_bp, 1000);
    assert.equal(aggregatesOf([member('CHEF', { quirkId: Q.NERVOUS_TELL, detained: true })]).enemy_stance_leak_bp, undefined);
  });

  test('a promoted NERVOUS_TELL captain leaks the stance, once with a crew member', () => {
    const traits = [captain('PILOT', Q.NERVOUS_TELL)];
    const tell = member('CHEF', { quirkId: Q.NERVOUS_TELL });
    assert.equal(aggregatesOf([], { traits }).enemy_stance_leak_bp, 1000);
    assert.equal(aggregatesOf([tell], { traits }).enemy_stance_leak_bp, 1000);
    assert.equal(aggregatesOf([{ ...tell, detained: true }], { traits }).enemy_stance_leak_bp, 1000);
  });

  test('component wear follows each installed component quality', () => {
    const { quality_wear_mult_milli: wear } = aggregatesOf([], {
      tiers: { SHIELDS: 2, WEAPONS: 1, LANDER: 1 },
      extra: { HULL: { quality: 'ARTISAN' }, WEAPONS: { quality: 'CHEAP' } }
    });
    assert.deepEqual(wear, { HULL: 700, SHIELDS: 1000, WEAPONS: 1250, ENGINES: 1000, ENERGY: 1000, RADAR: 1000, SENSORS: 1000, CARGO: 1000 });
  });
});

describe('engine restore multipliers', () => {
  test('a solo pilot restores at the base time', () => {
    assert.deepEqual(restoreOf([]), { withEngineer: 1000, withoutEngineer: 1000, engineerId: undefined });
  });

  test('an Engineer by rank and morale band', () => {
    const novice = member('ENGINEER', { rank: 'NOVICE' });
    assert.deepEqual(restoreOf([novice]), { withEngineer: 850, withoutEngineer: 1000, engineerId: novice.id });
    assert.equal(restoreOf([member('ENGINEER', { rank: 'ADEPT' })]).withEngineer, 720);
    assert.equal(restoreOf([member('ENGINEER', { rank: 'MASTER' })]).withEngineer, 580);
    assert.equal(restoreOf([member('ENGINEER', { rank: 'MASTER', morale: 90 })]).withEngineer, 517);
    // An Engineer who cannot give orders does not count, and none is named.
    assert.deepEqual(restoreOf([member('ENGINEER', { morale: 40 })]), { withEngineer: 1000, withoutEngineer: 1000, engineerId: undefined });
    assert.deepEqual(restoreOf([member('ENGINEER', { traumaUntil: new Date(NOW + HOUR) })]).engineerId, undefined);
  });

  test('the design worked examples', () => {
    // Novice Engineer + H1_TRIM_THRUSTERS: 0.85 x 0.90.
    const novice = member('ENGINEER', { rank: 'NOVICE' });
    assert.deepEqual(restoreOf([novice], { traits: ['H1_TRIM_THRUSTERS'] }),
      { withEngineer: 765, withoutEngineer: 900, engineerId: novice.id });
    // Adept SPARTAN Engineer + H1 + H5: 0.72 x 0.90 x 0.90 x 0.85; without it the SPARTAN is gone too.
    const spartan = member('ENGINEER', { quirkId: Q.SPARTAN });
    assert.deepEqual(restoreOf([spartan], { traits: ['H1_TRIM_THRUSTERS', 'H5_DEAD_RECKONING'] }),
      { withEngineer: 496, withoutEngineer: 765, engineerId: spartan.id });
    // Master COOL_HEADED Engineer + H1 + H5 + a captain promoted from an Engineer: floored at 0.40.
    const cool = member('ENGINEER', { rank: 'MASTER', quirkId: Q.COOL_HEADED });
    assert.deepEqual(restoreOf([cool], { traits: ['H1_TRIM_THRUSTERS', 'H5_DEAD_RECKONING', captain('ENGINEER')] }),
      { withEngineer: RESTORE_MULT_FLOOR_MILLI, withoutEngineer: 650, engineerId: cool.id });
  });

  test('a LAZY Engineer slows its own work', () => {
    assert.deepEqual(restoreOf([member('ENGINEER', { rank: 'NOVICE', quirkId: Q.LAZY })]).withEngineer, 935);
    // LAZY on anyone else changes nothing.
    assert.equal(restoreOf([member('CHEF', { quirkId: Q.LAZY })]).withoutEngineer, 1000);
  });

  test('a captain promoted from a LAZY Engineer slows the restore, once with a LAZY Engineer', () => {
    const traits = [captain('ENGINEER', Q.LAZY)];
    // 0.85 innate Engineer x 1.1 LAZY.
    assert.deepEqual(restoreOf([], { traits }), { withEngineer: 935, withoutEngineer: 935, engineerId: undefined });
    // Novice LAZY Engineer: (1 - 0.15) x 0.85 x 1.1.
    const lazy = member('ENGINEER', { rank: 'NOVICE', quirkId: Q.LAZY });
    assert.deepEqual(restoreOf([lazy], { traits }), { withEngineer: 795, withoutEngineer: 935, engineerId: lazy.id });
    assert.equal(restoreOf([], { traits: [captain('PILOT', Q.LAZY)] }).withoutEngineer, 1000);
  });

  test('each restore quirk counts once, from working, unhurt crew or the captain', () => {
    const restore = (crew, traits) => restoreOf(crew, { traits }).withoutEngineer;
    assert.equal(restore([member('CHEF', { quirkId: Q.QUICK_STUDY }), member('PILOT', { quirkId: Q.QUICK_STUDY })]), 950);
    assert.equal(restore([member('CHEF', { quirkId: Q.QUICK_STUDY }), member('PILOT', { quirkId: Q.COOL_HEADED })]), 874);
    assert.equal(restore([member('CHEF', { quirkId: Q.SPARTAN })]), 900);
    assert.equal(restore([member('CHEF', { quirkId: Q.SPARTAN, traumaUntil: new Date(NOW + HOUR) })]), 1000);
    assert.equal(restore([member('CHEF', { quirkId: Q.SPARTAN, detained: true })]), 1000);
    assert.equal(restore([member('CHEF', { quirkId: Q.EAGER, morale: 50 })]), 920);
    assert.equal(restore([member('CHEF', { quirkId: Q.EAGER, morale: 49 })]), 1000);
    assert.equal(restore([member('CHEF', { quirkId: Q.PERFECTIONIST, morale: 87 })]), 1000);
    assert.equal(restore([member('CHEF', { quirkId: Q.PERFECTIONIST, morale: 88 })]), 920);
    // A promoted captain's quirk counts at its innate morale (75): EAGER does, PERFECTIONIST does not.
    assert.equal(restore([], [captain('PILOT', Q.QUICK_STUDY)]), 950);
    assert.equal(restore([], [captain('PILOT', Q.EAGER)]), 920);
    assert.equal(restore([], [captain('PILOT', Q.PERFECTIONIST)]), 1000);
    assert.equal(restore([], [captain('ENGINEER')]), 850);
    assert.equal(restore([], ['H5_DEAD_RECKONING']), 850);
  });

  test('both multipliers stay within [400, 1100]', () => {
    const traits = ['H1_TRIM_THRUSTERS', 'H5_DEAD_RECKONING', captain('ENGINEER', Q.QUICK_STUDY)];
    const crew = [
      member('ENGINEER', { rank: 'MASTER', morale: 100, quirkId: Q.COOL_HEADED }),
      member('PILOT', { quirkId: Q.SPARTAN }), member('CHEF', { quirkId: Q.EAGER }),
      member('DOCTOR', { quirkId: Q.PERFECTIONIST, morale: 95 })
    ];
    const { withEngineer, withoutEngineer } = restoreOf(crew, { traits });
    assert.equal(withEngineer, RESTORE_MULT_FLOOR_MILLI);
    // Without the Engineer its COOL_HEADED goes too: 0.90 x 0.92 x 0.92 x 0.95 x 0.90 x 0.85 x 0.85.
    assert.equal(withoutEngineer, 471);
    for (const quirkId of Object.values(Q)) {
      for (const rank of ['NOVICE', 'ADEPT', 'MASTER']) {
        for (const morale of [50, 85, 100]) {
          const r = restoreOf([member('ENGINEER', { rank, morale, quirkId })]);
          for (const value of [r.withEngineer, r.withoutEngineer]) {
            assert.ok(value >= RESTORE_MULT_FLOOR_MILLI && value <= RESTORE_MULT_CEILING_MILLI, `${quirkId} ${rank} ${morale}: ${value}`);
          }
        }
      }
    }
  });
});

describe('claim size', () => {
  test('the fullest roster stays under 3.25 KB', () => {
    // A Hull Tier 5 ship with the Fleet Quartermaster's extra slot carries 8 crew, at most 9 orders (a Smuggler gives
    // two). Every one a LOYALIST homed in alpha (each order then signs a refusal and a rival bonus), on every
    // component installed at Tier 5 and CHEAP.
    const classes = ['GUNNER', 'ENGINEER', 'PILOT', 'NAVIGATOR', 'SCIENCE', 'DOCTOR', 'QUARTERMASTER', 'SMUGGLER'];
    const loyalists = classes.map((c) => member(c, { rank: 'MASTER', morale: 100, quirkId: Q.LOYALIST, homeFactionId: 'alpha' }));
    const resistant = classes.map((c) => member(c, { rank: 'MASTER', morale: 100, quirkId: Q.COOL_HEADED }));
    const tiers = Object.fromEntries(defaultComponents().map((c) => [c.type, c.type === 'LANDER' ? 3 : 5]));
    const extra = Object.fromEntries(defaultComponents().map((c) => [c.type, { quality: 'CHEAP' }]));
    for (const crew of [loyalists, resistant]) {
      const full = claim(crew, { tiers, extra, traits: ['H1_TRIM_THRUSTERS', 'H5_DEAD_RECKONING', 'H6_FLEET_CAPTAIN', 'H7_BREAK_TURN', 'S7_FIRING_SOLUTION',
        captain('ENGINEER', Q.NERVOUS_TELL)] });
      assert.equal(full.orders.length, 9);
      assert.equal(full.crew_pool.length, 8);
      const bytes = Buffer.byteLength(JSON.stringify({ engines_offline_until_ms: NOW + 600_000, combat: full }));
      assert.ok(bytes < 3328, `combat claims are ${bytes} bytes`);
    }
  });
});

describe('session tokens', () => {
  const combatEnabled = env.COMBAT_ENABLED;
  before(() => { env.COMBAT_ENABLED = true; });
  after(() => { env.COMBAT_ENABLED = combatEnabled; });

  const login = async (pilot) => {
    const res = await app.inject({
      method: 'POST', url: '/auth/login', headers: attestationHeaders,
      payload: { email: pilot.email, password: PASSWORD, deviceId: 'login-test-device-id' }
    });
    assert.equal(res.statusCode, 200, res.body);
    return app.jwt.decode(json(res).token);
  };

  test('a login carries the combat claims', async () => {
    const pilot = await newPilot('Combat');
    const bare = app.jwt.decode(pilot.token);
    assert.equal(bare.engines_offline_until_ms, 0);
    assert.deepEqual(bare.combat.orders, []);
    assert.deepEqual(bare.combat.crew_pool, []);
    assert.equal(bare.combat.aggregates.max_orders_per_beat, 1);

    const hired = Date.now() - 60_000;
    const gunner = await addCrew(pilot, { crewClass: 'GUNNER', rank: 'MASTER', morale: 90, hiredAt: new Date(hired) });
    const engineer = await addCrew(pilot, {
      crewClass: 'ENGINEER', rank: 'ADEPT', morale: 75, quirkId: Q.COOL_HEADED, hiredAt: new Date(hired + 1000)
    });
    const claims = await login(pilot);
    assert.deepEqual(claims.combat.orders.map((o) => [o.order_id, o.crew_id, o.strength_milli]), [
      [COMBAT_ORDER_ID.PRECISION_VOLLEY, gunner.id, 1553],
      [COMBAT_ORDER_ID.EMERGENCY_SHUNT, engineer.id, 1030]
    ]);
    assert.deepEqual(claims.combat.crew_pool, [{ crew_id: gunner.id }, { crew_id: engineer.id, trauma_resist_bp: 3000 }]);
    assert.equal(claims.combat.aggregates.engineer_crew_id, engineer.id);
    assert.equal(claims.combat.aggregates.engine_restore_mult_milli, 662);
    assert.equal(claims.combat.aggregates.engine_restore_no_eng_mult_milli, 1000);
    assert.equal(claims.engines_offline_until_ms, 0);
  });

  test('a reissued token recomputes them and never copies the caller', async () => {
    const pilot = await newPilot('Combat');
    const user = app.jwt.decode(pilot.token);
    const doctor = await addCrew(pilot, { crewClass: 'DOCTOR', rank: 'NOVICE', morale: 75 });
    await addCrew(pilot, { crewClass: 'GUNNER', detainedUntil: new Date(Date.now() + HOUR) });
    await addCrew(pilot, { crewClass: 'PILOT', traumaUntil: new Date(Date.now() + HOUR) });
    const stale = {
      ...user, combat: { orders: [{ order_id: 1, crew_id: 'forged', strength_milli: 9999 }] }, engines_offline_until_ms: 1,
      engines_offline_started_at_ms: 1
    };
    const token = await reissueToken(app, { user: stale }, user.ship_attributes, user.factions);
    const claims = app.jwt.decode(token);
    assert.deepEqual(claims.combat.orders.map((o) => [o.order_id, o.crew_id]), [[COMBAT_ORDER_ID.COMBAT_TRIAGE, doctor.id]]);
    // The detained Gunner is not aboard; the traumatized Pilot is, but gives no order.
    assert.equal(claims.combat.crew_pool.length, 2);
    assert.equal(claims.combat.aggregates.trauma_chance_mult_milli, 800);
    assert.equal(claims.engines_offline_until_ms, 0);
    assert.equal(claims.engines_offline_started_at_ms, 0);
  });
});

describe('session tokens with COMBAT_ENABLED off', () => {
  const combatEnabled = env.COMBAT_ENABLED;
  before(() => { env.COMBAT_ENABLED = false; });
  after(() => { env.COMBAT_ENABLED = combatEnabled; });

  test('neither a login nor a reissue carries the combat claims', async () => {
    const pilot = await newPilot('Combat');
    await addCrew(pilot, { crewClass: 'GUNNER', rank: 'MASTER', morale: 90 });
    const res = await app.inject({
      method: 'POST', url: '/auth/login', headers: attestationHeaders,
      payload: { email: pilot.email, password: PASSWORD, deviceId: 'login-test-device-id' }
    });
    assert.equal(res.statusCode, 200, res.body);
    const user = app.jwt.decode(json(res).token);
    assert.equal('combat' in user, false);
    assert.equal('engines_offline_until_ms' in user, false);

    const stale = {
      ...user, combat: { orders: [{ order_id: 1, crew_id: 'forged', strength_milli: 9999 }] }, engines_offline_until_ms: 1,
      engines_offline_started_at_ms: 1
    };
    const claims = app.jwt.decode(await reissueToken(app, { user: stale }, user.ship_attributes, user.factions));
    assert.equal('combat' in claims, false);
    assert.equal('engines_offline_until_ms' in claims, false);
    assert.equal('engines_offline_started_at_ms' in claims, false);
  });
});
