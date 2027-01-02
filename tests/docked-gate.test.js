import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { app, closeApp } from './helpers.js';
import Fastify from 'fastify';
import dockedGatePlugin from '../src/plugins/docked-gate.js';

before(async () => { await app.ready(); });
after(closeApp);

// The docked services: each refuses a locked-out pilot and, at the guild shipyard or a casino, a docking no berth permit
// covers.
const GATED = [
  'POST /game/captain/trait', 'POST /game/captain/rest', 'POST /game/captain/retire', 'POST /game/captain/doctrine',
  'POST /game/captain/jury-rig',
  'POST /game/crew/board', 'POST /game/crew/hire', 'POST /game/crew/dismiss', 'POST /game/crew/standby', 'POST /game/crew/activate',
  'POST /game/crew/jury-rig', 'POST /game/crew/promote', 'POST /game/crew/treat-trauma', 'POST /game/crew/shore-leave',
  'POST /game/crew/shore-pay',
  'POST /game/crew/pay-arrears',
  'POST /game/cargo/buy', 'POST /game/cargo/clear-export', 'POST /game/cargo/refine', 'POST /game/cargo/refine/collect',
  'POST /game/factions/colors', 'POST /game/factions/renounce-paragon', 'POST /game/factions/mining-permit',
  'GET /game/intel/pool', 'POST /game/intel/gather',
  'POST /game/missions/accept', 'POST /game/missions/abandon', 'POST /game/missions/disembark', 'POST /game/missions/complete',
  'POST /ship/upgrade', 'POST /ship/repair',
  'POST /game/casino/race', 'POST /game/casino/leave', 'POST /game/casino/loan', 'POST /game/casino/table',
  'POST /game/casino/table/sit',
  'POST /game/ship/exotic', 'POST /game/ship/exotic/quote'
];
// Only what a broke or unwelcome pilot needs to recover: selling cargo and charts, undocking, and paying its customs fines
// and the house's loan.
const EXEMPT = [
  'POST /game/cargo/sell', 'POST /game/charts/sell', 'POST /game/ship/undock', 'POST /game/customs/settle',
  'POST /game/casino/loan/repay'
];

const routesOf = (docked) => app.dockedRoutes.filter((route) => route.docked === docked).map(({ method, url }) => `${method} ${url}`).sort();

describe('the docked route registry', () => {
  test('every route under /game and /ship is classified, and only the docked services are gated', () => {
    assert.ok(app.dockedRoutes.length > GATED.length + EXEMPT.length);
    for (const route of app.dockedRoutes) {
      assert.ok(['gated', 'exempt', 'none'].includes(route.docked), `${route.method} ${route.url}`);
      assert.ok(route.url.startsWith('/game/') || route.url.startsWith('/ship/'), route.url);
      assert.notEqual(route.method, 'HEAD');
    }
    assert.deepEqual(routesOf('gated'), [...GATED].sort());
    assert.deepEqual(routesOf('exempt'), [...EXEMPT].sort());
  });

  test('chart registration, the berth purchase and guild shipyard leads take no docked receipt: they are not docked services', () => {
    const none = routesOf('none');
    for (const route of [
      'POST /game/charts/register-planet', 'POST /game/charts/claim-system', 'POST /game/dock/berth', 'GET /game/dock/berth/permits',
      'GET /game/credits', 'GET /game/catalog', 'GET /ship/loadout', 'POST /game/intel/guild-yard-lead', 'GET /game/intel/guild-yards'
    ]) {
      assert.ok(none.includes(route), route);
    }
    assert.ok(!app.dockedRoutes.some((route) => route.url === '/game/dock/berth/status'), 'the pay-after-docking status route is gone');
  });
});

// A server with the gate and the routes `register` adds under /game, ready, or the error that kept it from starting.
// The plugin returns nothing: a Fastify instance is thenable, and returning one would wait on the server it is loading in.
async function serverWith(register) {
  const server = Fastify();
  await server.register(dockedGatePlugin);
  await server.register(async (scope) => { register(scope); }, { prefix: '/game' });
  await server.ready();
  return server;
}

describe('the docked gate at startup', () => {
  test('a route under /game or /ship that declares no docked class keeps the server from starting', async () => {
    await assert.rejects(
      serverWith((scope) => scope.post('/forgotten', async () => ({}))),
      /POST \/game\/forgotten declares no docked class/
    );
    await assert.rejects(
      serverWith((scope) => scope.get('/plain', async () => ({}))),
      /GET \/game\/plain declares no docked class/
    );
    await assert.rejects(
      serverWith((scope) => scope.post('/typo', { config: { docked: 'gate' } }, async () => ({}))),
      /POST \/game\/typo declares no docked class/
    );
  });
});
