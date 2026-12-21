// Proves an answer against the OpenAPI document of the app under test: the schema a route declares for the status it
// answered is the schema the real answer is checked with, so a schema that is wrong, or that drops a field, fails here.
//
//   const res = await call(pilot, 'POST', '/ship/repair', { dockedReceipt });
//   await expectConforms(res, 'POST', '/ship/repair');
//
// Two checks, both on the answer a handler really gave:
//   1. Nothing was dropped or changed by serialisation. Fastify serialises through the response schema, which writes
//      only the properties it declares, so the value the handler handed to reply.send is compared with the body that
//      arrived, field for field.
//   2. The body is valid against the declared schema made strict: every object that lists properties refuses any other,
//      so a field the schema does not name is a failure, and so is a wrong type, a missing required property or a null
//      where none is declared.
// `path` is the route as the OpenAPI document spells it ('/game/crew/{crewId}/dismiss'), not the URL called.
import assert from 'node:assert/strict';
import { assertConforms, documentOf } from './answer-checks.js';
import { app } from './helpers.js';

/** The strict schema a route declares for `status` (undefined when it declares none). */
export async function answerSchema(method, path, status, server = app) {
  const { strict: document } = await documentOf(server);
  const operation = document.paths[path]?.[method.toLowerCase()];
  assert.ok(operation, `${method} ${path} is not in the OpenAPI document`);
  return operation.responses?.[status]?.content?.['application/json']?.schema;
}

/**
 * Asserts that the injected answer `res` to `method path` matches what the route declares for its status.
 * `status` defaults to the status of the answer. `server` is the Fastify instance that answered, when it is not the app
 * under test (a test's own server for the routes that exist only in development). The fourth argument is the status, or
 * `{ status, server }`.
 */
export async function expectConforms(res, method, path, options = {}) {
  const { status = res.statusCode, server = app } = typeof options === 'number' ? { status: options } : options;
  const schema = await answerSchema(method, path, status, server);
  assert.ok(schema, `${method} ${path} declares no JSON answer for ${status}`);
  return assertConforms(server, res, schema, `${method} ${path} ${status}`);
}
