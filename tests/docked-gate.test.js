import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { app, closeApp } from './helpers.js';
import Fastify from 'fastify';
import dockedGatePlugin, { dockedClassProblem } from '../src/plugins/docked-gate.js';
import { dockedGateNotApplicable } from '../src/lib/docked-gate.js';

before(async () => { await app.ready(); });
after(closeApp);

// The docked services: each refuses a locked-out pilot and, at the guild shipyard, a docking no berth permit covers.
const GATED = [
  'POST /game/captain/trait', 'POST /game/captain/rest', 'POST /game/captain/retire', 'POST /game/captain/doctrine',
  'POST /game/captain/jury-rig',
  'POST /game/crew/board', 'POST /game/crew/hire', 'POST /game/crew/dismiss', 'POST /game/crew/standby', 'POST /game/crew/activate',
  'POST /game/crew/jury-rig', 'POST /game/crew/promote', 'POST /game/crew/treat-trauma', 'POST /game/crew/shore-leave',
  'POST /game/crew/pay-arrears',
  'POST /game/cargo/clear-export',
  'POST /game/factions/colors', 'POST /game/factions/renounce-paragon', 'POST /game/factions/mining-permit',
  'GET /game/intel/pool', 'POST /game/intel/gather',
  'POST /game/missions/accept', 'POST /game/missions/abandon', 'POST /game/missions/disembark', 'POST /game/missions/complete',
  'POST /ship/upgrade', 'POST /ship/repair'
];
// Only what a broke or unwelcome pilot needs to recover: selling cargo and charts, and undocking.
const EXEMPT = ['POST /game/cargo/sell', 'POST /game/charts/sell', 'POST /game/ship/undock'];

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

  test('chart registration and the berth purchase take no docked receipt: they are not docked services', () => {
    const none = routesOf('none');
    for (const route of [
      'POST /game/charts/register-planet', 'POST /game/charts/claim-system', 'POST /game/dock/berth', 'GET /game/dock/berth/permits',
      'GET /game/credits', 'GET /ship/loadout'
    ]) {
      assert.ok(none.includes(route), route);
    }
    assert.ok(!app.dockedRoutes.some((route) => route.url === '/game/dock/berth/status'), 'the pay-after-docking status route is gone');
  });
});

const RECEIPT_BODY = { body: { type: 'object', properties: { dockedReceipt: { type: 'object' } } } };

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
      serverWith((scope) => scope.post('/forgotten', { schema: RECEIPT_BODY }, async () => ({}))),
      /POST \/game\/forgotten declares no docked class/
    );
    await assert.rejects(
      serverWith((scope) => scope.get('/plain', async () => ({}))),
      /GET \/game\/plain declares no docked class/
    );
  });

  test('a classification that does not fit the route keeps the server from starting', async () => {
    await assert.rejects(
      serverWith((scope) => scope.post('/docked', { schema: RECEIPT_BODY, config: { docked: 'none' } }, async () => ({}))),
      /takes a docked receipt, so it must be gated or exempt/
    );
    await assert.rejects(
      serverWith((scope) => scope.post('/nothing', { config: { docked: 'gated' } }, async () => ({}))),
      /is gated but takes no docked receipt/
    );
    await assert.rejects(
      serverWith((scope) => scope.post('/free', { schema: RECEIPT_BODY, config: { docked: 'exempt' } }, async () => ({}))),
      /exempt from the docked gate without a reason/
    );
    await assert.rejects(
      serverWith((scope) => scope.post('/typo', { schema: RECEIPT_BODY, config: { docked: 'gate' } }, async () => ({}))),
      /declares no docked class/
    );
  });

  test('the rules read the docked receipt in the body, or in the query of a GET, and leave other trees alone', () => {
    const query = { querystring: { type: 'object', properties: { receipt: { type: 'string' } } } };
    assert.equal(dockedClassProblem({ method: 'GET', url: '/game/terminal', schema: query, config: { docked: 'gated' } }), null);
    assert.match(dockedClassProblem({ method: 'GET', url: '/game/terminal', schema: query, config: { docked: 'none' } }), /must be gated or exempt/);
    assert.equal(dockedClassProblem({ method: 'POST', url: '/auth/login', schema: RECEIPT_BODY, config: {} }), null);
    assert.equal(dockedClassProblem({ method: 'POST', url: '/gamekeeper', schema: RECEIPT_BODY, config: {} }), null);
    assert.equal(
      dockedClassProblem({ method: 'POST', url: '/ship/leave', schema: {}, config: { docked: 'exempt', exemptBecause: 'a pilot can always leave' } }),
      null
    );
  });
});

describe('the docked gate at answer time', () => {
  test('a gated route that answers success to a docked request without running the gate answers 500 instead', async () => {
    const server = await serverWith((scope) => {
      scope.post('/forgets', { schema: RECEIPT_BODY, config: { docked: 'gated' } }, async () => ({ served: true }));
      scope.post('/refuses', { schema: RECEIPT_BODY, config: { docked: 'gated' } }, async (request, reply) => reply.code(403).send({ code: 'no' }));
      scope.post('/in-flight', { schema: RECEIPT_BODY, config: { docked: 'gated' } }, async (request) => {
        dockedGateNotApplicable(request);
        return { served: true };
      });
    });
    try {
      const forgot = await server.inject({ method: 'POST', url: '/game/forgets', payload: { dockedReceipt: {} } });
      assert.equal(forgot.statusCode, 500, forgot.body);
      assert.equal(forgot.json().code, 'docked_gate_skipped');
      // Without a docked receipt there is no docking to gate, and a refusal serves nothing.
      assert.equal((await server.inject({ method: 'POST', url: '/game/forgets', payload: {} })).statusCode, 200);
      assert.equal((await server.inject({ method: 'POST', url: '/game/refuses', payload: { dockedReceipt: {} } })).statusCode, 403);
      // A route that declares the request not a docked one serves it.
      assert.equal((await server.inject({ method: 'POST', url: '/game/in-flight', payload: { dockedReceipt: {} } })).statusCode, 200);
    } finally {
      await server.close();
    }
  });
});
