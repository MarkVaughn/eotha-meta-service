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
import Fastify from 'fastify';
import Ajv2020 from 'ajv/dist/2020.js';
import { app } from './helpers.js';

// The payload each reply was handed, by the ServerResponse it writes to (res.raw.res of an injected answer).
const sent = new WeakMap();
let patched = false;

function recordSends() {
  if (patched) return;
  patched = true;
  // Reply.prototype is shared by every Fastify instance; find it through a throwaway one.
  const probe = Fastify();
  let replyPrototype;
  probe.get('/', (request, reply) => {
    replyPrototype = reply;
    while (replyPrototype && !Object.hasOwn(replyPrototype, 'send')) replyPrototype = Object.getPrototypeOf(replyPrototype);
    return 'ok';
  });
  return probe.inject('/').then(async () => {
    await probe.close();
    assert.ok(replyPrototype, 'could not find Fastify\'s Reply prototype');
    const send = replyPrototype.send;
    replyPrototype.send = function recordedSend(payload, ...rest) {
      const plain = payload !== null && typeof payload === 'object' && !(payload instanceof Error) &&
        !Buffer.isBuffer(payload) && typeof payload.pipe !== 'function';
      if (plain) sent.set(this.raw, payload);
      return send.call(this, payload, ...rest);
    };
  });
}

// Every object schema that lists properties and says nothing about others refuses them.
function strict(node) {
  if (Array.isArray(node)) return node.map(strict);
  if (node === null || typeof node !== 'object') return node;
  const copy = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, strict(value)]));
  const types = [].concat(node.type ?? []);
  if (types.includes('object') && node.properties && node.additionalProperties === undefined) copy.additionalProperties = false;
  return copy;
}

// The strict document and the compiled validators of each server asked about (the app under test, or a server of a test's own).
const documents = new WeakMap();
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });

async function documentOf(server) {
  if (!documents.has(server)) {
    await recordSends();
    await server.ready();
    documents.set(server, { strict: strict(JSON.parse(JSON.stringify(server.swagger()))), validators: new Map() });
  }
  return documents.get(server);
}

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
  const body = JSON.parse(res.body);

  const raw = sent.get(res.raw.res);
  if (raw !== undefined) {
    assert.deepStrictEqual(body, JSON.parse(JSON.stringify(raw)), `${method} ${path} ${status}: serialisation dropped or changed part of the answer`);
  }

  const key = `${method} ${path} ${status}`;
  const { strict: document, validators } = documents.get(server);
  if (!validators.has(key)) {
    validators.set(key, ajv.compile({ ...schema, components: document.components }));
  }
  const validate = validators.get(key);
  if (!validate(body)) {
    assert.fail(`${key}: the answer does not match its schema:\n${JSON.stringify(validate.errors, null, 2)}\n${res.body}`);
  }
  return body;
}
