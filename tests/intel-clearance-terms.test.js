// The clearance terms GET /game/intel/pool sends (clearanceTermsOf) against the rules gathering enforces (costOf, visibleAt):
// a client that prices and filters cards by the served terms must agree with the service on every band, category and price.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { BASE_COSTS_CREDITS, CLEARANCES, INTEL_CATEGORIES } from '../src/config/intel.js';
import { clearanceTermsOf, costOf, visibleAt } from '../src/lib/intel.js';

const ALL_NAMES = Object.keys(INTEL_CATEGORIES);

// What a client computes from the served terms alone. A megastructure rumour bears no surcharge: its price is flat.
const servedCost = (terms, item) => {
  if (item.isFreeAmbient || item.baseCostCredits === 0) return 0;
  if (item.category === INTEL_CATEGORIES.INTEL_CATEGORY_MEGASTRUCTURE_RUMOUR) return item.baseCostCredits;
  return Math.round(item.baseCostCredits * (100 + terms.surcharge_pct) / 100);
};
const servedReads = (terms, name, cost) =>
  terms.readable_categories.includes(name) || (terms.free_readable_categories.includes(name) && cost === 0);

describe('clearanceTermsOf: the terms a pool response carries', () => {
  test('names each band\'s surcharge and categories', () => {
    assert.deepEqual(clearanceTermsOf('INTEL_CLEARANCE_PROBATIONARY'), {
      surcharge_pct: 25,
      readable_categories: ['INTEL_CATEGORY_OUTFITTER_TIP', 'INTEL_CATEGORY_MEGASTRUCTURE_RUMOUR'],
      free_readable_categories: ['INTEL_CATEGORY_DRIFTING_BODY']
    });
    assert.deepEqual(clearanceTermsOf('INTEL_CLEARANCE_SYNDICATE_TAP').readable_categories,
      ['INTEL_CATEGORY_OUTFITTER_TIP', 'INTEL_CATEGORY_MISSION_LEAD', 'INTEL_CATEGORY_MEGASTRUCTURE_RUMOUR']);
    assert.deepEqual(clearanceTermsOf('INTEL_CLEARANCE_CIVILIAN').readable_categories, ALL_NAMES.filter((name) => name !== 'INTEL_CATEGORY_FACTION_RECRUITMENT'));
    assert.deepEqual(clearanceTermsOf('INTEL_CLEARANCE_ACCESS_REFUSED').readable_categories, []);
    for (const clearance of ['INTEL_CLEARANCE_REGISTERED_OPERATIVE', 'INTEL_CLEARANCE_SECURITY_LEVEL_3', 'INTEL_CLEARANCE_ADMIRALTY']) {
      assert.deepEqual(clearanceTermsOf(clearance).readable_categories, ALL_NAMES, clearance);
    }
    for (const clearance of Object.keys(CLEARANCES).filter((name) => name !== 'INTEL_CLEARANCE_PROBATIONARY')) {
      assert.equal(clearanceTermsOf(clearance).surcharge_pct, 0, clearance);
    }
  });

  test('agree with what gathering charges and reads, for every band, category and list price', () => {
    for (const clearance of Object.keys(CLEARANCES).filter((name) => name !== 'INTEL_CLEARANCE_ACCESS_REFUSED')) {
      const terms = clearanceTermsOf(clearance);
      for (const [name, category] of Object.entries(INTEL_CATEGORIES)) {
        for (const baseCostCredits of [...BASE_COSTS_CREDITS, 1, 3, 7]) {
          for (const isFreeAmbient of baseCostCredits === 0 ? [true, false] : [false, true]) {
            const item = { category, baseCostCredits, isFreeAmbient };
            const label = `${clearance} ${name} ${baseCostCredits}${isFreeAmbient ? ' free' : ''}`;
            const cost = costOf(item, clearance);
            assert.equal(servedCost(terms, item), cost, label);
            assert.equal(servedReads(terms, name, cost), visibleAt(item, clearance), label);
          }
        }
      }
    }
  });
});
