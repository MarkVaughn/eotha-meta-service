// The two checks behind tests/schema-conformance.js, for any server, and the audit that runs them on every answer a suite
// gets from the route groups it names. Imports no server, so tests/helpers.js can wrap the app under test with it.
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import Ajv2020 from 'ajv/dist/2020.js';

// What each reply was handed, by the ServerResponse it writes to (res.raw.res of an injected answer).
const sent = new WeakMap();
let recording;

/** Records every reply.send from now on. */
export function recordSends() {
  // Reply.prototype is shared by every Fastify instance; find it through a throwaway one.
  recording ??= (async () => {
    const probe = Fastify();
    let replyPrototype;
    probe.get('/', (request, reply) => {
      replyPrototype = reply;
      while (replyPrototype && !Object.hasOwn(replyPrototype, 'send')) replyPrototype = Object.getPrototypeOf(replyPrototype);
      return 'ok';
    });
    await probe.inject('/');
    await probe.close();
    assert.ok(replyPrototype, 'could not find Fastify\'s Reply prototype');
    const send = replyPrototype.send;
    replyPrototype.send = function recordedSend(payload, ...rest) {
      const plain = payload !== null && typeof payload === 'object' && !(payload instanceof Error) &&
        !Buffer.isBuffer(payload) && typeof payload.pipe !== 'function';
      sent.set(this.raw, { url: this.request.routeOptions?.url, method: this.request.method, ...(plain && { payload }) });
      return send.call(this, payload, ...rest);
    };
  })();
  return recording;
}

// Every object schema that lists properties and says nothing about others refuses them. So does one left open
// (additionalProperties: true) for what an older row may hold: today's answers carry only what is listed.
function strict(node) {
  if (Array.isArray(node)) return node.map(strict);
  if (node === null || typeof node !== 'object') return node;
  const copy = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, strict(value)]));
  const types = [].concat(node.type ?? []);
  if (types.includes('object') && node.properties && (node.additionalProperties ?? true) === true) copy.additionalProperties = false;
  return copy;
}

// The strict document and the compiled validators of each server asked about (the app under test, or a server of a test's own).
const documents = new WeakMap();
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });

export async function documentOf(server) {
  if (!documents.has(server)) {
    await recordSends();
    await server.ready();
    documents.set(server, { strict: strict(JSON.parse(JSON.stringify(server.swagger()))), validators: new Map() });
  }
  return documents.get(server);
}

/** Asserts that `res` drops nothing of what was sent and is valid against the strict `schema` of `key`. Returns the body. */
export function assertConforms(server, res, schema, key) {
  const body = JSON.parse(res.body);
  const raw = sent.get(res.raw.res)?.payload;
  if (raw !== undefined) {
    assert.deepStrictEqual(body, JSON.parse(JSON.stringify(raw)), `${key}: serialisation dropped or changed part of the answer`);
  }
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

// Fastify refuses a body it cannot read or take before any route's schema applies.
const beforeTheRoute = (res) => res.statusCode === 413 || res.statusCode === 415 || /"code":"FST_ERR_CTP_/.test(res.body);

/** How many answers the audit has checked, for a test to see that it runs. */
export const audit = { checked: 0 };

/**
 * From now on every answer `server.inject` gets from a route tagged with one of `tags` is checked as expectConforms
 * checks it, and a JSON answer with a status the route does not declare fails. So every test of those routes proves their
 * schemas.
 */
export function auditAnswers(server, tags) {
  const inject = server.inject.bind(server);
  async function audited(options) {
    await recordSends();
    const res = await inject(options);
    const reply = sent.get(res.raw.res);
    if (!reply?.url || !String(res.headers['content-type']).includes('application/json')) return res;
    const { strict: document } = await documentOf(server);
    const operation = document.paths[reply.url]?.[reply.method.toLowerCase()];
    if (!operation?.tags?.some((tag) => tags.includes(tag))) return res;
    const schema = operation.responses[res.statusCode]?.content?.['application/json']?.schema;
    const key = `${reply.method} ${reply.url} ${res.statusCode}`;
    if (!schema && beforeTheRoute(res)) return res;
    assert.ok(schema, `${key}: the route declares no answer for this status\n${res.body}`);
    assertConforms(server, res, schema, key);
    audit.checked += 1;
    return res;
  }
  // inject() with no options or with a callback is Fastify's chaining form: left as it is.
  server.inject = (options, callback) => (options === undefined || callback !== undefined ? inject(options, callback) : audited(options));
}
