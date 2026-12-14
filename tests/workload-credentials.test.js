// With the second inbound and the separate outbound credential set, each direction has its own value.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

const SECONDARY = 'test-only-second-inbound-credential-0123456789';
const OUTBOUND = 'test-only-outbound-engine-credential-0123456789';

const presented = [];
const engine = createServer((request, response) => {
  presented.push(request.headers['x-eotha-workload-credential']);
  response.writeHead(503).end();
});
await new Promise((resolve) => engine.listen(0, '127.0.0.1', resolve));

process.env.INTERNAL_RTSE_CREDENTIAL_SECONDARY = SECONDARY;
process.env.INTERNAL_RTSE_OUTBOUND_CREDENTIAL = OUTBOUND;
process.env.RTSE_INTERNAL_URL = `http://127.0.0.1:${engine.address().port}`;
// helpers.js imports the app, so the variables must be set first.
const { app, closeApp, INTERNAL_RTSE_CREDENTIAL } = await import('./helpers.js');

after(async () => {
  await closeApp();
  engine.close();
});

test('the internal routes accept both inbound values and not the outbound one', async () => {
  const status = async (credential) => (await app.inject({
    method: 'GET',
    url: '/internal/v1/rtse/players/not-a-pilot/authority',
    headers: { 'x-eotha-workload-credential': credential }
  })).statusCode;
  assert.equal(await status(INTERNAL_RTSE_CREDENTIAL), 404);
  assert.equal(await status(SECONDARY), 404);
  assert.equal(await status(OUTBOUND), 401);
});

test('the engine is called with the outbound value', async () => {
  await app.ready();
  await app.territory.lookup('881f1d4887fffff');
  assert.deepEqual(presented, [OUTBOUND]);
});
