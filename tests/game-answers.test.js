// The route groups tests/helpers.js audits: that the audit runs, and the answers of the routes that take no engine-signed
// record. The refusals and the signed-record routes are proved by the suites of each group, through the same audit.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { app, call, closeApp, newPilot } from './helpers.js';
import { audit } from './answer-checks.js';
import { expectConforms } from './schema-conformance.js';

before(async () => { await app.ready(); });
after(closeApp);

const READS = [
  '/game/prices', '/game/credits', '/game/trades', '/game/missions/lockouts', '/game/missions/active', '/game/charts/inventory',
  '/game/cargo', '/game/cargo/refine', '/game/factions/mining-permits', '/game/catalog', '/game/intel/guild-yards',
  '/game/customs/fines'
];

describe('answers of the game routes', () => {
  test('every read answers as its schema says', async () => {
    const pilot = await newPilot('Reader');
    for (const url of READS) {
      const res = await call(pilot, 'GET', url);
      assert.equal(res.statusCode, 200, `${url}: ${res.body}`);
      await expectConforms(res, 'GET', url);
    }
  });

  test('the audit checks what a suite injects', async () => {
    const pilot = await newPilot('Audited');
    const checked = audit.checked;
    await call(pilot, 'GET', '/game/credits');
    assert.equal(audit.checked, checked + 1);
  });

  test('a session is missing, then opened and read back', async () => {
    const pilot = await newPilot('Session');
    const missing = await call(pilot, 'GET', '/game/session');
    assert.equal(missing.statusCode, 404, missing.body);
    await expectConforms(missing, 'GET', '/game/session');
    const opened = await call(pilot, 'POST', '/game/session', { rtseHost: 'localhost:8080' });
    assert.equal(opened.statusCode, 200, opened.body);
    await expectConforms(opened, 'POST', '/game/session');
    const read = await call(pilot, 'GET', '/game/session');
    assert.equal(read.statusCode, 200, read.body);
    await expectConforms(read, 'GET', '/game/session');
  });

  test('the station board, a new cargo lease and a chart that is not there', async () => {
    const pilot = await newPilot('Visitor');
    const cooldown = await call(pilot, 'GET', '/game/missions/cooldown?originId=00000000-0000-4000-8000-000000000001');
    assert.equal(cooldown.statusCode, 200, cooldown.body);
    await expectConforms(cooldown, 'GET', '/game/missions/cooldown');
    const lease = await call(pilot, 'POST', '/game/cargo/lease');
    assert.equal(lease.statusCode, 200, lease.body);
    await expectConforms(lease, 'POST', '/game/cargo/lease');
    const chart = await call(pilot, 'GET', '/game/charts/query?planetId=nowhere');
    assert.equal(chart.statusCode, 404, chart.body);
    await expectConforms(chart, 'GET', '/game/charts/query');
  });
});
