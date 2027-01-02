// The OpenAPI document of the app under test: the routes of the described groups are all there, tagged and secured, and their
// answer schemas keep the rules that make a schema describe an answer exactly (src/schemas/shared.js).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { app, closeApp } from './helpers.js';
import { OPENAPI_TAGS } from '../src/config/openapi.js';

before(async () => { await app.ready(); });
after(closeApp);

// Every route of the groups described so far. The routes that exist only in development (register, link/email, dev-login) or
// only with Sign in with Google configured are not routed under test; their answers are proved in tests/auth-dev-answers.test.js and
// tests/auth-google-answers.test.js, and the exported file carries them.
const GROUP_ROUTES = {
  auth: [
    'POST /auth/login', 'POST /auth/guest', 'POST /auth/refresh', 'POST /auth/logout', 'POST /auth/attestation/challenge',
    'POST /auth/player/reset',
    'POST /auth/attestation/app-attest/keys'
  ],
  ship: [
    'GET /ship/loadout', 'POST /ship/dev/passengers', 'POST /ship/upgrade', 'POST /ship/repair',
    'GET /game/ship/exotic', 'POST /game/ship/exotic', 'POST /game/ship/exotic/quote'
  ],
  crew: [
    'GET /game/crew', 'POST /game/crew/board', 'POST /game/crew/hire', 'POST /game/crew/dismiss', 'POST /game/crew/standby',
    'POST /game/crew/activate', 'POST /game/crew/jury-rig', 'POST /game/crew/promote', 'POST /game/crew/treat-trauma',
    'POST /game/crew/shore-leave', 'POST /game/crew/shore-pay', 'POST /game/crew/pay-arrears'
  ],
  captain: ['GET /game/captain', 'POST /game/captain/trait', 'POST /game/captain/rest'],
  'captain-retirement': ['GET /game/captain/retired', 'POST /game/captain/retire', 'POST /game/captain/doctrine', 'POST /game/captain/jury-rig'],
  onboarding: [
    'GET /game/onboarding/pilot', 'POST /game/onboarding/pilot', 'POST /game/onboarding/pilot/species', 'GET /game/onboarding', 'POST /game/onboarding/stance',
    'POST /game/onboarding/motivation', 'POST /game/onboarding/advance', 'POST /game/onboarding/skip', 'POST /game/settings/player-hails'
  ],
  dock: ['GET /game/dock/berth/permits', 'POST /game/dock/berth'],
  undock: ['POST /game/ship/undock'],
  session: ['GET /game/session', 'POST /game/session'],
  trade: ['GET /game/prices', 'GET /game/credits', 'GET /game/trades', 'POST /game/trade/sell'],
  missions: [
    'GET /game/missions/cooldown', 'GET /game/missions/lockouts', 'POST /game/missions/accept',
    'GET /game/missions/active', 'POST /game/missions/abandon', 'POST /game/missions/disembark',
    'POST /game/missions/complete', 'POST /game/missions/seizure', 'POST /game/missions/crew-opinions'
  ],
  charts: [
    'POST /game/charts/register-planet', 'POST /game/charts/claim-system', 'GET /game/charts/inventory',
    'GET /game/charts/query', 'POST /game/charts/sell'
  ],
  cargo: [
    'GET /game/cargo', 'POST /game/cargo/lease', 'POST /game/cargo/manifest', 'POST /game/cargo/sell',
    'POST /game/cargo/buy', 'POST /game/cargo/clear-export'
  ],
  refine: ['GET /game/cargo/refine', 'POST /game/cargo/refine', 'POST /game/cargo/refine/collect'],
  npc: ['POST /game/npc/ransom', 'POST /game/npc/trade', 'POST /game/npc/rescue', 'POST /game/npc/tip'],
  factions: [
    'POST /game/factions/colors', 'POST /game/factions/renounce-paragon', 'GET /game/factions/mining-permits',
    'POST /game/factions/mining-permit', 'POST /game/factions/mining-violation'
  ],
  catalog: ['GET /game/catalog'],
  expeditions: ['POST /game/expeditions/crew-manifest', 'POST /game/expeditions/settle'],
  combat: ['POST /game/combat/settle'],
  intel: [
    'GET /game/intel/pool', 'POST /game/intel/gather', 'POST /game/intel/guild-yard-lead',
    'GET /game/intel/guild-yards'
  ],
  customs: ['GET /game/customs/fines', 'POST /game/customs/settle'],
  megastructures: ['GET /game/megastructures', 'POST /game/megastructures/claim', 'GET /game/shellworld'],
  casino: [
    'GET /game/casino', 'POST /game/casino/race', 'POST /game/casino/race/settle', 'POST /game/casino/leave',
    'POST /game/casino/loan', 'POST /game/casino/loan/repay', 'POST /game/casino/table', 'POST /game/casino/table/sit',
    'GET /game/casino/table/hand', 'POST /game/casino/table/play', 'POST /game/casino/table/answer',
    'POST /game/casino/table/leave'
  ]
};
// The auth routes routed under test are public: the session they open is their answer.

const document = () => app.swagger();
const operations = () => Object.entries(document().paths).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({ key: `${method.toUpperCase()} ${path}`, path, operation })));
const JSON_TYPE = 'application/json';

function walk(node, visit, at = '') {
  if (Array.isArray(node)) return node.forEach((item, index) => walk(item, visit, `${at}/${index}`));
  if (node === null || typeof node !== 'object') return;
  visit(node, at);
  for (const [key, value] of Object.entries(node)) walk(value, visit, `${at}/${key}`);
}

describe('the OpenAPI document', () => {
  test('is OpenAPI 3.1 with the bearer scheme and the groups\' tags, and does not describe the engine\'s control plane', () => {
    const doc = document();
    assert.match(doc.openapi, /^3\.1\./);
    assert.equal(doc.info.title, 'Eotha meta-service');
    assert.ok(doc.components.securitySchemes.bearerAuth);
    assert.deepEqual(doc.tags.map((tag) => tag.name), OPENAPI_TAGS.map((tag) => tag.name));
    assert.deepEqual(Object.keys(doc.paths).filter((path) => path.startsWith('/internal')), []);
  });

  test('every route of every described group is there, tagged and summarised', () => {
    const byKey = new Map(operations().map((entry) => [entry.key, entry.operation]));
    for (const [group, keys] of Object.entries(GROUP_ROUTES)) {
      for (const key of keys) {
        const operation = byKey.get(key);
        assert.ok(operation, `${key} is not in the document`);
        assert.deepEqual(operation.tags, [group], key);
        assert.ok(operation.summary, `${key} has no summary`);
        assert.ok(operation.description, `${key} has no description`);
      }
    }
  });

  test('no route is tagged with a group that does not list it', () => {
    const listed = new Set(Object.values(GROUP_ROUTES).flat());
    const unlisted = operations().filter(({ key, operation }) => operation.tags?.length && !listed.has(key)).map(({ key }) => key);
    assert.deepEqual(unlisted, []);
  });

  test('every route of a group names the bearer scheme, except the public auth routes', () => {
    const byKey = new Map(operations().map((entry) => [entry.key, entry.operation]));
    for (const [group, keys] of Object.entries(GROUP_ROUTES)) {
      for (const key of keys) {
        const security = byKey.get(key).security;
        // Player reset is the one auth route that acts on a signed-in pilot.
        const expectsToken = group !== 'auth' || key === 'POST /auth/player/reset';
        assert.equal(Boolean(security?.some((requirement) => 'bearerAuth' in requirement)), expectsToken, key);
      }
    }
  });

  test('every route of a group declares a success answer with a JSON schema, a 429 and a 500', () => {
    const byKey = new Map(operations().map((entry) => [entry.key, entry.operation]));
    for (const keys of Object.values(GROUP_ROUTES)) {
      for (const key of keys) {
        const { responses } = byKey.get(key);
        const success = Object.keys(responses).filter((status) => /^(2|3)\d\d$/.test(status));
        assert.ok(success.length > 0, `${key} declares no success answer`);
        for (const status of success) {
          if (status === '304') assert.equal(responses[status].content, undefined, `${key} 304 has a body`);
          else assert.ok(responses[status].content?.[JSON_TYPE]?.schema, `${key} ${status} has no JSON schema`);
        }
        for (const status of ['429', '500']) assert.ok(responses[status], `${key} does not declare ${status}`);
      }
    }
  });

  test('every route of a group that authenticates declares its 401, and every one with a request schema its 400', () => {
    const byKey = new Map(operations().map((entry) => [entry.key, entry.operation]));
    for (const keys of Object.values(GROUP_ROUTES)) {
      for (const key of keys) {
        const operation = byKey.get(key);
        if (operation.security?.some((requirement) => 'bearerAuth' in requirement)) {
          assert.ok(operation.responses['401'], `${key} does not declare 401`);
        }
        if (operation.requestBody || operation.parameters?.length) {
          assert.ok(operation.responses['400'], `${key} does not declare 400`);
        }
      }
    }
  });

  test('the answer schemas keep the serialiser\'s rules: no object without properties, no oneOf, anyOf or allOf', () => {
    const problems = [];
    for (const keys of Object.values(GROUP_ROUTES)) {
      for (const key of keys) {
        const operation = operations().find((entry) => entry.key === key).operation;
        for (const [status, response] of Object.entries(operation.responses)) {
          walk(response.content?.[JSON_TYPE]?.schema, (schema, at) => {
            const types = [].concat(schema.type ?? []);
            if (types.includes('object') && !schema.properties && schema.additionalProperties === undefined) {
              problems.push(`${key} ${status}${at}: an object with neither properties nor additionalProperties is serialised as {}`);
            }
            for (const keyword of ['oneOf', 'anyOf', 'allOf']) {
              if (keyword in schema) problems.push(`${key} ${status}${at}: ${keyword} makes an answer that matches no branch a 500`);
            }
          });
        }
      }
    }
    assert.deepEqual(problems, []);
  });

  test('every reference resolves to a component', () => {
    const doc = document();
    const refs = [];
    walk(doc, (node) => { if (typeof node.$ref === 'string') refs.push(node.$ref); });
    assert.ok(refs.length > 0);
    for (const ref of refs) {
      assert.match(ref, /^#\/components\/schemas\//, ref);
      assert.ok(doc.components.schemas[ref.split('/').pop()], `${ref} does not exist`);
    }
  });

  test('every property listed as required in an answer schema is declared', () => {
    const problems = [];
    const check = (node, at) => {
      if (!Array.isArray(node.required) || !node.properties) return;
      for (const name of node.required) if (!(name in node.properties)) problems.push(`${at}: required ${name} is not a property`);
    };
    walk(document().components.schemas, check, 'components');
    for (const { key, operation } of operations()) {
      if (!operation.tags?.length) continue;
      for (const [status, response] of Object.entries(operation.responses)) walk(response.content?.[JSON_TYPE]?.schema, check, `${key} ${status}`);
    }
    assert.deepEqual(problems, []);
  });
});
