import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { DockableKind, SecurityLevel, Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import { stationServices } from '../src/lib/outfitting-station.js';

// stationServices reads the dock profile a verified DockedReceipt V4 signs (eotha-contracts 1.40.0). A value the
// engine signs as UNSPECIFIED, or a number this service does not know, is unknown and grants nothing.
describe('stationServices reads the signed dock profile', () => {
  test('dockableKind is the signed kind, and UNSPECIFIED for an unknown number', () => {
    for (const kind of ['RESEARCH', 'MINING', 'TRADING', 'COLONY', 'SHIPYARD', 'CASINO']) {
      const signed = DockableKind[`DOCKABLE_KIND_${kind}`];
      assert.equal(stationServices.dockableKind({ dockableKind: signed }), signed, kind);
    }
    for (const unknown of [DockableKind.DOCKABLE_KIND_UNSPECIFIED, 7, 99, -1, undefined]) {
      assert.equal(stationServices.dockableKind({ dockableKind: unknown }), DockableKind.DOCKABLE_KIND_UNSPECIFIED, `${unknown}`);
    }
  });

  test('isOutpost is true for a moon or planet outpost alone; a station and an unknown class are not', () => {
    assert.deepEqual([1, 2, 3, 4, 0, 99, undefined].map((dockClass) => stationServices.isOutpost({ dockClass })),
      [false, false, true, true, false, false, false]);
  });

  test('wealth is the signed wealth, and UNSPECIFIED for an unknown number', () => {
    for (const band of ['THRIVING', 'COMFORTABLE', 'STRUGGLING', 'DESTITUTE']) {
      const signed = Wealth[`WEALTH_${band}`];
      assert.equal(stationServices.wealth({ wealth: signed }), signed, band);
    }
    for (const unknown of [Wealth.WEALTH_UNSPECIFIED, 5, 99, undefined]) {
      assert.equal(stationServices.wealth({ wealth: unknown }), Wealth.WEALTH_UNSPECIFIED, `${unknown}`);
    }
  });

  test('a LOW or NULL security dock is low-security; HIGH, UNSPECIFIED and an unknown number are not', () => {
    assert.equal(stationServices.isLowSecDock({ securityLevel: SecurityLevel.SECURITY_LEVEL_LOW }), true);
    assert.equal(stationServices.isLowSecDock({ securityLevel: SecurityLevel.SECURITY_LEVEL_NULL }), true);
    for (const level of [SecurityLevel.SECURITY_LEVEL_HIGH, SecurityLevel.SECURITY_LEVEL_UNSPECIFIED, 4, 99, undefined]) {
      assert.equal(stationServices.isLowSecDock({ securityLevel: level }), false, `${level}`);
    }
  });

  test('kinds are required, and only the guild shipyard (signed SHIPYARD, 1.44.0) is a major shipyard', () => {
    assert.equal(stationServices.requireKnownDockableKind, true);
    assert.equal(DockableKind.DOCKABLE_KIND_SHIPYARD, 5);
    assert.equal(stationServices.isMajorShipyard({ dockableKind: DockableKind.DOCKABLE_KIND_SHIPYARD, wealth: Wealth.WEALTH_THRIVING }), true);
    for (const kind of ['UNSPECIFIED', 'RESEARCH', 'MINING', 'TRADING', 'COLONY', 'CASINO']) {
      const dockableKind = DockableKind[`DOCKABLE_KIND_${kind}`];
      assert.equal(stationServices.isMajorShipyard({ dockableKind, wealth: Wealth.WEALTH_THRIVING }), false, kind);
    }
    for (const unknown of [7, 99, undefined]) {
      assert.equal(stationServices.isMajorShipyard({ dockableKind: unknown }), false, `${unknown}`);
    }
  });
});
