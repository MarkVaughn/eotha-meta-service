// Building blocks for the answer (response) schemas of the routes that are described in the OpenAPI document
// (src/config/openapi.js). Read this before writing a schema.
//
// A Fastify response schema does two jobs at once. It documents the answer, and it SERIALISES it: fast-json-stringify
// writes only the properties a schema declares and drops the rest, so an undeclared field silently disappears from the
// answer. A schema here must therefore describe the answer exactly as the handler sends it today:
//   - declare every property the handler can send (a map keyed by ids is `additionalProperties`, not an empty object);
//   - a value that can be null needs `nullable(...)`: a `type: 'string'` field holding null is written as "";
//   - use `integer` only where the value is always whole (an integer field holding 1.5 is written as 1), else `number`;
//   - an `object` with neither `properties` nor `additionalProperties` is written as {};
//   - `required` lists only properties that are present in every answer of that status: a missing required property is a
//     500, not a missing field;
//   - do not use oneOf/anyOf in a response schema: a value that matches no branch is a 500. Describe alternatives as one
//     object whose alternative properties are optional, and say in the description when each appears.
// tests/schema-conformance.js proves the schemas against real answers (see tests/ship-schema.test.js).

/** The bearer scheme every authenticated route names (src/config/openapi.js declares it). */
export const SECURITY = Object.freeze([{ bearerAuth: [] }]);

export const string = Object.freeze({ type: 'string' });
export const integer = Object.freeze({ type: 'integer' });
export const number = Object.freeze({ type: 'number' });
export const boolean = Object.freeze({ type: 'boolean' });

/** `schema` that may also be null: 'string' becomes ['string', 'null'], 'object' ['object', 'null']. Not for a $ref (write the object inline). */
export function nullable(schema) {
  if (!schema.type) throw new Error('nullable() needs a schema with a type');
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  return { ...schema, type: [...types, 'null'] };
}

/** A string that is one of `values`. fast-json-stringify does not check the enum: it documents, it never refuses. */
export const enumOf = (values, extra = {}) => ({ type: 'string', enum: [...values], ...extra });

/** An object with the given properties. `required` names the ones present in every answer. */
export function object(properties, { required = [], description, additionalProperties } = {}) {
  return {
    type: 'object',
    ...(description && { description }),
    properties,
    ...(required.length > 0 && { required }),
    ...(additionalProperties !== undefined && { additionalProperties })
  };
}

/** An array of `items`. */
export const array = (items, extra = {}) => ({ type: 'array', items, ...extra });

/** An object keyed by arbitrary ids whose values all match `values`. */
export const dictionary = (values, extra = {}) => ({ type: 'object', additionalProperties: values, ...extra });

/**
 * The body of every refusal. Fastify's own errors (a failed validation: 400 FST_ERR_VALIDATION) carry
 * statusCode, code, error and message; the service's refusals carry `error` (a sentence, or a code for the older ones) and
 * mostly a `code` a client branches on, with a few extra numbers named per route (errorBody).
 */
export const API_ERROR_ID = 'ApiError';
export const ApiError = {
  $id: API_ERROR_ID,
  type: 'object',
  description: 'A refusal. Branch on `code` when it is present, never on the wording of `error` or `message`.',
  properties: {
    statusCode: { type: 'integer', description: 'The HTTP status; present on Fastify errors (validation failures) and internal errors.' },
    error: { type: 'string', description: 'A sentence, or for the older refusals the code itself.' },
    code: { type: 'string', description: 'Machine-readable cause, for example docked_receipt_required.' },
    message: { type: 'string', description: 'More detail; present on validation failures, internal errors and 503s.' }
  }
};
export const apiError = Object.freeze({ $ref: `${API_ERROR_ID}#` });

/**
 * An ApiError that also carries the named extra properties, for a refusal that answers more than a code (the cost of
 * what was refused, a ceiling). `codes` documents the `code` values the status can carry.
 */
export function errorBody(extra = {}, { codes, description } = {}) {
  return {
    type: 'object',
    ...(description && { description }),
    properties: {
      ...ApiError.properties,
      ...(codes && { code: { type: 'string', enum: [...codes], description: ApiError.properties.code.description } }),
      ...extra
    }
  };
}

const VALIDATION = { description: 'The request failed validation (code FST_ERR_VALIDATION).' };

/**
 * The refusals every route can give, to spread into `response` before its own statuses:
 *   validated  the route declares a body, querystring or params schema: 400 FST_ERR_VALIDATION;
 *   authed     the route runs fastify.authenticate: 401 (no or bad token or a deleted pilot; code session_revoked, or token_stale on writes);
 * and, for every route, 429 (rate_limited, or too_many_requests_in_flight on an authenticated one) and the 500 the
 * error handler gives (internal_error). A route that answers one of these with a body of its own declares that status
 * after the spread.
 */
export function standardErrors({ validated = false, authed = true } = {}) {
  return {
    ...(validated && { 400: { ...apiError, ...VALIDATION } }),
    ...(authed && { 401: { ...apiError, description: 'No valid session token, or it no longer names a live login (code session_revoked) or the current authority revision (code token_stale).' } }),
    429: { ...apiError, description: 'Rate limited (code rate_limited) or too many requests in flight for the pilot (code too_many_requests_in_flight); see Retry-After.' },
    500: { ...apiError, description: 'The server could not complete the request (code internal_error).' }
  };
}

/** The 503 of a route behind fastify.requireClaimKey: the code is the `error` itself, and there is no `code`. */
export const claimKeyUnavailable = Object.freeze(errorBody(
  { error: { type: 'string', enum: ['CLAIM_KEY_NOT_CONFIGURED'], description: 'The machine-readable cause.' } },
  { description: 'The service has no engine claim public key configured (error CLAIM_KEY_NOT_CONFIGURED; there is no code).' }
));

// --- Refusals shared by the docked routes -----------------------------------------------------------------------------
// A route with `config.docked: 'gated'` verifies the docked receipt in its request (lib/docked-receipt.js) and then runs the
// docked gate (lib/docked-gate.js); each refusal below is one of those. Spread the properties into errorBody() for the status
// that carries them and list the codes in `codes`.

/** 403: no receipt sent, a receipt that is not this pilot's or fails its signature, or one that is stale (or whose docking has ended). */
export const DOCKED_RECEIPT_CODES = Object.freeze(['docked_receipt_required', 'docked_receipt_invalid', 'docked_receipt_expired']);

/** 403: the station (or the guild whose dock it is) has locked the pilot out. */
export const STATION_LOCKOUT_CODE = 'station_locked_out';
export const stationLockoutProps = Object.freeze({
  station_id: { type: 'string', description: 'The station entity id, lower case.' },
  guild_id: { type: 'string', description: 'Present when a guild\'s ban (merc-guild or casino-house), not the station\'s lockout, refused the pilot.' },
  until_ms: { type: 'integer', description: 'Unix time in milliseconds at which the lockout ends.' },
  remaining_ms: { type: 'integer' }
});

/** 402: a guild shipyard or a casino ringworld does no business until the berth is paid (POST /game/dock/berth). */
export const BERTH_UNPAID_CODE = 'berth_fee_unpaid';
export const berthUnpaidProps = Object.freeze({
  station_id: { type: 'string' },
  fee_credits: { type: 'integer', description: 'The berth or docking fee to pay.' }
});

/** 402 without a code: the balance does not cover `cost`. */
export const insufficientCreditsProps = Object.freeze({
  cost: { type: 'integer', description: 'What was refused, in credits.' },
  credits: { type: 'integer', description: 'The pilot\'s balance.' }
});

/** Schemas registered once on the root instance (src/schemas/index.js) and referenced as { $ref: 'Id#' }. */
export const schemas = [ApiError];

// The one field every answer uses for what Shore Contacts saved (shoreContactsNote in src/config/crew-morale.js).
export const shoreContactsProperties = Object.freeze({
  moraleLossWithoutShoreContacts: {
    type: 'integer',
    description: 'The morale the member would have lost without the captain upgrade Shore Contacts. Present only when it lost morale here and Shore Contacts made the loss smaller.'
  }
});
