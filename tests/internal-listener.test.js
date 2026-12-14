// With INTERNAL_PORT set, the engine's routes are on their own listener and nowhere else.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.INTERNAL_PORT = '3999';
// helpers.js imports the app, so the variable must be set first.
const { app, closeApp, internalRtseHeaders } = await import('./helpers.js');

const AUTHORITY = '/internal/v1/rtse/players/not-a-pilot/authority';
let publicUrl;
let internalUrl;

before(async () => {
  publicUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = await app.listenInternal({ port: 0, host: '127.0.0.1' });
  internalUrl = `http://127.0.0.1:${port}`;
});
after(async () => {
  await closeApp();
  await assert.rejects(fetch(`${internalUrl}${AUTHORITY}`), 'the internal listener closes with the server');
});

const get = async (base, path, headers = internalRtseHeaders) => {
  const res = await fetch(`${base}${path}`, { headers });
  return { status: res.status, body: await res.json() };
};

describe('internal listener', () => {
  test('serves the engine routes, still behind the workload credential', async () => {
    const res = await get(internalUrl, AUTHORITY);
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'PILOT_NOT_FOUND');
    assert.equal((await get(internalUrl, AUTHORITY, {})).status, 401);
  });

  test('the public listener no longer serves them, with or without the credential', async () => {
    for (const headers of [internalRtseHeaders, {}]) {
      for (const path of [AUTHORITY, AUTHORITY.replace('internal', '%69nternal')]) {
        const res = await get(publicUrl, path, headers);
        assert.equal(res.status, 404);
        assert.equal(res.body.error, 'Not Found');
      }
    }
  });

  test('serves no public route and no probe', async () => {
    assert.equal((await get(internalUrl, '/.well-known/jwks.json')).status, 404);
    assert.equal((await get(internalUrl, '/game/credits')).status, 404);
    assert.equal((await get(internalUrl, '/health')).status, 404);
    assert.equal((await get(internalUrl, '/ready')).status, 404);
    assert.equal((await get(publicUrl, '/health')).status, 200);
    assert.equal((await get(publicUrl, '/.well-known/jwks.json')).status, 200);
  });
});
