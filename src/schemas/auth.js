import { COMPONENT_TYPES } from '../config/components.js';
import { QUALITY_GRADES } from '../config/outfitting.js';
import { apiError, array, boolean, enumOf, errorBody, integer, object, standardErrors, string } from './shared.js';

// Answer schemas of the /auth routes (src/routes/auth). A sign-in is the one place a client has no token yet, so these
// routes are public (no bearer security) except linking an email and the start of Sign in with Google, which may carry one.

export const schemas = [];

const spawnPoint = object({
  latitude: { type: 'number' },
  longitude: { type: 'number' },
  h3_index: { type: 'string', description: 'The H3 cell of the home harbor.' }
}, { required: ['latitude', 'longitude', 'h3_index'] });

// Where the pilot stands in the story (src/lib/onboarding.js onboardingView).
const onboarding = { $ref: 'OnboardingView#' };

const sessionPlayer = object({
  id: { type: 'string' },
  callsign: { type: 'string' },
  anonymous: { type: 'boolean', description: 'True for a guest, who has linked no email, Google or Apple account.' },
  spawn_point: spawnPoint
}, { required: ['id', 'callsign', 'anonymous', 'spawn_point'] });

/** What a sign-in, guest login, Google exchange or refresh hands back. */
const sessionProperties = {
  token: { type: 'string', description: 'The short-lived access token (a JWT); send it as a bearer token.' },
  refreshToken: { type: 'string', description: 'Rotating: each use of POST /auth/refresh consumes it and answers its successor.' },
  expiresIn: { type: 'integer', description: 'Lifetime of the access token, in seconds.' },
  gateway_ws_url: { type: 'string', description: 'The WebSocket URL of the realtime gateway.' },
  created: { type: 'boolean', description: 'Guest login, Google exchange and native sign-in only: true when this call created the player.' },
  onboarding,
  player: sessionPlayer
};
const sessionRequired = ['token', 'refreshToken', 'expiresIn', 'gateway_ws_url', 'onboarding', 'player'];
const session = (description) => ({ ...object(sessionProperties, { required: sessionRequired }), description });

const attestationRefusals = {
  403: errorBody({}, {
    description: 'Device attestation was refused: none sent, the platform is not supported, or the verifier rejected it. attestation_challenge_invalid: get a new challenge and try again. attestation_key_unknown (App Attest): make and register a new key.',
    codes: ['attestation_required', 'attestation_platform_unsupported', 'attestation_failed', 'attestation_challenge_invalid', 'attestation_key_unknown']
  }),
  503: errorBody({}, { description: 'No attestation verifier is registered and unattested sign-in is not allowed.', codes: ['attestation_unavailable'] })
};

/** A refusal whose `error` is itself the machine-readable code (the older auth refusals carry no `code`). */
const codedError = (codes, description) => errorBody({ error: { type: 'string', enum: codes, description: 'The machine-readable cause.' } }, { description });

const publicErrors = standardErrors({ validated: true, authed: false });

export const registerResponses = {
  201: { ...object({ id: string, callsign: string }, { required: ['id', 'callsign'] }), description: 'The account exists; sign in with POST /auth/login.' },
  ...publicErrors,
  400: errorBody({}, { description: 'The request failed validation, or the callsign or email is already taken (error "Callsign or Email already exists.").' }),
  ...attestationRefusals
};

export const loginResponses = {
  200: session('Signed in.'),
  ...publicErrors,
  401: errorBody({}, { description: 'Wrong email or password (error "Invalid user credentials.").' }),
  429: errorBody({}, {
    description: 'Too many sign-in attempts for this account (code login_delayed, wait Retry-After seconds), or rate limited (code rate_limited).',
    codes: ['login_delayed', 'rate_limited']
  }),
  ...attestationRefusals
};

export const guestResponses = {
  200: session('Signed in as the guest bound to this device, created on the first call from it.'),
  ...publicErrors,
  409: codedError(['device_account_linked'], 'This device\'s guest has been linked to an account: sign in with it instead.'),
  ...attestationRefusals
};

export const refreshResponses = {
  200: session('A new access token and the replacement refresh token.'),
  ...publicErrors,
  401: codedError(['invalid_refresh_token', 'refresh_token_reused'], 'The refresh token is unknown, expired or revoked, or was used before (the whole login is then revoked).')
};

export const logoutResponses = {
  200: { ...object({ success: boolean }, { required: ['success'] }), description: 'The login the refresh token belongs to has ended (an unknown token is ignored).' },
  ...publicErrors
};

export const resetResponses = {
  200: { ...object({ reset: boolean }, { required: ['reset'] }), description: 'The account is gone.' },
  ...standardErrors({ validated: true, authed: true })
};

export const linkEmailResponses = {
  200: {
    ...object({
      token: { type: 'string', description: 'A fresh access token for the same login.' },
      expiresIn: integer,
      player: object({ id: string, callsign: string, anonymous: boolean }, { required: ['id', 'callsign', 'anonymous'] })
    }, { required: ['token', 'expiresIn', 'player'] }),
    description: 'The guest now has the email and password; the player id is unchanged.'
  },
  ...standardErrors({ validated: true, authed: true }),
  409: codedError(['email_or_callsign_taken', 'already_linked'], 'The email or callsign belongs to another player, or this player is already linked.')
};

export const googleStartResponses = {
  200: { ...object({ url: { type: 'string', description: 'The Google consent URL: navigate the browser to it.' } }, { required: ['url'] }), description: 'Also sets the cookies the flow needs; the browser must keep them.' },
  ...standardErrors({ validated: true, authed: true }),
  400: errorBody({ error: { type: 'string', description: 'invalid_return_to, or the validation message.' } }, { description: 'The request failed validation, or returnTo is not a same-origin path (error invalid_return_to).' }),
  409: codedError(['already_linked'], 'The calling guest is already linked to an account.'),
  502: codedError(['google_start_failed'], 'Google\'s sign-in could not be started.')
};

export const googleCallbackResponses = {
  302: { description: 'Redirects the browser back to the client at <origin><returnTo>#eotha_auth_code=<one-time code>, or with #eotha_auth_error=<code> when sign-in failed.' },
  ...standardErrors({ validated: false, authed: false })
};

export const googleExchangeResponses = {
  200: session('Signed in with the Google account; created says whether this call created the player.'),
  ...publicErrors,
  401: codedError(['invalid_code'], 'The one-time code is unknown, used, expired or its player is gone.')
};

export const challengeResponses = {
  200: {
    ...object({
      challenge: { type: 'string', description: '32 random bytes, base64url without padding.' },
      expiresIn: { type: 'integer', description: 'Lifetime of the challenge, in seconds.' }
    }, { required: ['challenge', 'expiresIn'] }),
    description: 'A new challenge for this device id.'
  },
  ...publicErrors
};

export const appAttestKeyResponses = {
  201: { ...object({ keyId: string }, { required: ['keyId'] }), description: 'The key is registered; assert with it.' },
  ...publicErrors,
  403: errorBody({}, {
    description: 'The challenge is unknown, used, expired or another device\'s, or the attestation did not verify.',
    codes: ['attestation_challenge_invalid', 'attestation_failed']
  }),
  409: errorBody({}, { description: 'This key is registered already: assert with it.', codes: ['attestation_key_exists'] }),
  503: errorBody({}, { description: 'App Attest is not configured on this service.', codes: ['attestation_unavailable'] })
};

export const nativeSignInResponses = {
  200: session('Signed in, or the calling guest is now linked; created says whether this call created the player.'),
  ...publicErrors,
  401: {
    ...apiError,
    description: 'error invalid_id_token: the ID token did not verify. error invalid_nonce: the nonce is not a live challenge of this device id. With an access token, the usual refusals of one too (code session_revoked or token_stale).'
  },
  409: codedError(['already_linked', 'identity_already_linked', 'email_in_use'], 'already_linked: the calling player is not a guest. identity_already_linked: the identity belongs to another player; sign in without a token to use that one. email_in_use: another player has the identity\'s email; sign in the way that player did.'),
  ...attestationRefusals
};

export const devLoginResponses = {
  200: {
    ...object({
      token: { type: 'string', description: 'A token valid for 24 hours.' },
      gateway_ws_url: string,
      player: object({
        id: string,
        callsign: string,
        dev: boolean,
        ship: object({
          components: array(object({
            type: enumOf(COMPONENT_TYPES),
            tier: integer,
            quality: enumOf(QUALITY_GRADES),
            healthPct: integer
          }, { required: ['type', 'tier', 'quality', 'healthPct'] })),
          ship_attributes: { $ref: 'ShipAttributes#' }
        }, { required: ['components', 'ship_attributes'] }),
        spawn_point: spawnPoint
      }, { required: ['id', 'callsign', 'dev', 'ship', 'spawn_point'] })
    }, { required: ['token', 'gateway_ws_url', 'player'] }),
    description: 'A real session token for the named dev pilot, created on first use.'
  },
  ...publicErrors
};
