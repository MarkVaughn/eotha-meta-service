import { DEFAULT_HARBOR } from '../../config/harbor.js';
import { DEVICE_ID_MAX_LENGTH, DEVICE_ID_MIN_LENGTH } from '../../config/auth.js';
import {
  appAttestKeyResponses, challengeResponses, devLoginResponses, googleCallbackResponses, nativeSignInResponses, googleExchangeResponses, googleStartResponses, guestResponses, linkEmailResponses,
  loginResponses, logoutResponses, refreshResponses, registerResponses, resetResponses
} from '../../schemas/auth.js';
import { SECURITY } from '../../schemas/shared.js';

export const registerSchema = {
  tags: ['auth'],
  summary: 'Register an email account (development only)',
  description: 'Development only: the route is not registered in production, where nothing verifies that the caller owns an address. Needs device attestation unless the service allows unattested sign-in.',
  response: registerResponses,
  body: {
    type: 'object',
    required: ['email', 'password', 'callsign', 'latitude', 'longitude', 'h3Index', 'deviceId'],
    properties: {
      deviceId: { type: 'string', minLength: DEVICE_ID_MIN_LENGTH, maxLength: DEVICE_ID_MAX_LENGTH },
      email: { type: 'string', format: 'email' },
      password: { type: 'string', minLength: 6 },
      callsign: { type: 'string', minLength: 3 },
      latitude: { type: 'number' },
      longitude: { type: 'number' },
      h3Index: { type: 'string', maxLength: 15 }
    }
  },
};

// Where the browser reports the player is (WGS84 degrees), sent on the sign-ins that may create a
// player. It only places a new player's home harbor (see harborAt in src/lib/harbor.js): a value
// that is missing, not a number or out of range is ignored rather than refused, and the player then
// gets the default harbor. The schema deliberately declares no type, so nothing here is ever a 400.
const reportedLocation = {
  latitude: { description: 'Latitude in degrees, -90 to 90. Optional; anything else is ignored.' },
  longitude: { description: 'Longitude in degrees, -180 to 180. Optional; anything else is ignored.' }
};

export const loginSchema = {
  tags: ['auth'],
  summary: 'Sign in with email and password',
  description: 'Needs device attestation (X-Attestation-Platform and X-Attestation-Token headers) unless the service allows unattested sign-in. Failed attempts on one account are throttled per client address.',
  response: loginResponses,
  body: {
    type: 'object',
    required: ['email', 'password', 'deviceId'],
    properties: {
      email: { type: 'string' },
      password: { type: 'string' },
      deviceId: { type: 'string', minLength: DEVICE_ID_MIN_LENGTH, maxLength: DEVICE_ID_MAX_LENGTH }
    }
  },
};

export const guestSchema = {
  tags: ['auth'],
  summary: 'Sign in as a guest',
  description: 'Instant launch: the first call from a device creates an anonymous player, later calls from the same device resume it. Needs device attestation unless the service allows unattested sign-in.',
  response: guestResponses,
  body: {
    type: 'object',
    required: ['deviceId'],
    properties: {
      deviceId: { type: 'string', minLength: DEVICE_ID_MIN_LENGTH, maxLength: DEVICE_ID_MAX_LENGTH },
      ...reportedLocation
    }
  },
};

export const googleStartSchema = {
  tags: ['auth'],
  summary: 'Start Sign in with Google',
  description: 'Only available when the service has Google credentials configured. Anonymous: signs in (or up) with Google. With a guest\'s access token: links Google to that guest in place. Navigate the browser to the answered url, keeping the cookies this sets.',
  security: [{}, ...SECURITY],
  response: googleStartResponses,
  body: {
    type: ['object', 'null'],
    properties: { returnTo: { type: 'string', maxLength: 512 } }
  }
};

export const googleCallbackSchema = {
  tags: ['auth'],
  summary: 'Return from Google (browser redirect)',
  description: 'Only available when the service has Google credentials configured. The redirect URI registered with Google (<public base URL>/auth/callback/google): Google sends the browser here with its own query (code, state, error); the answer is always a redirect.',
  response: googleCallbackResponses
};

export const googleExchangeSchema = {
  tags: ['auth'],
  summary: 'Exchange the Google sign-in code for a session',
  description: 'Only available when the service has Google credentials configured. Trades the one-time code from the redirect fragment (valid for 60 seconds, once) for the game session; a new Google player\'s harbor is placed at the optional latitude and longitude.',
  response: googleExchangeResponses,
  body: {
    type: 'object',
    required: ['code'],
    properties: { code: { type: 'string', minLength: 1, maxLength: 128 }, ...reportedLocation }
  }
};

const deviceId = { type: 'string', minLength: DEVICE_ID_MIN_LENGTH, maxLength: DEVICE_ID_MAX_LENGTH };

export const challengeSchema = {
  tags: ['auth'],
  summary: 'Get an attestation challenge',
  description: 'A single-use value, issued to one device id and valid for five minutes. It is the Play Integrity request\'s nonce; App Attest signs the SHA-256 of its UTF-8 bytes; a native Google or Apple sign-in puts it in the ID token\'s nonce. Each use needs its own.',
  response: challengeResponses,
  body: { type: 'object', required: ['deviceId'], properties: { deviceId } }
};

export const appAttestKeySchema = {
  tags: ['auth'],
  summary: 'Register an App Attest key (iPhone)',
  description: 'Once per key, before the first sign-in that asserts with it: the key identifier of generateKey(), the object attestKey() returned over SHA-256 of the challenge (base64), and that challenge. Sign-ins then send X-Attestation-Platform app-attest, X-Attestation-Token (the base64 assertion over SHA-256 of a new challenge), X-Attestation-Key-Id and X-Attestation-Challenge, with the same deviceId.',
  response: appAttestKeyResponses,
  body: {
    type: 'object',
    required: ['deviceId', 'keyId', 'challenge', 'attestation'],
    properties: {
      deviceId,
      keyId: { type: 'string', minLength: 1, maxLength: 64 },
      challenge: { type: 'string', minLength: 1, maxLength: 256 },
      attestation: { type: 'string', minLength: 1, maxLength: 32768 }
    }
  }
};

const PROVIDER_NAMES = { google: 'Google', apple: 'Apple' };

export const nativeSignInSchema = (provider) => ({
  tags: ['auth'],
  summary: `Sign in with ${PROVIDER_NAMES[provider]} from the app`,
  description: `Only available when the service has ${PROVIDER_NAMES[provider]} sign-in configured. Takes the ID token of the platform's sign-in sheet, whose nonce claim is a challenge from POST /auth/attestation/challenge (${provider === 'apple' ? 'as sent, or its SHA-256 in hex' : 'as sent'}). Without a token: signs in the identity's player, creating one the first time. With a guest's access token: links the identity to that guest, who keeps the same player id. Needs device attestation like guest sign-in.`,
  security: [{}, ...SECURITY],
  response: nativeSignInResponses,
  body: {
    type: 'object',
    required: ['idToken', 'nonce', 'deviceId'],
    properties: {
      idToken: { type: 'string', minLength: 1, maxLength: 16384 },
      nonce: { type: 'string', minLength: 1, maxLength: 256 },
      deviceId,
      ...reportedLocation
    }
  }
});

export const refreshSchema = {
  tags: ['auth'],
  summary: 'Refresh the session',
  description: 'Consumes the refresh token and answers a new access token with its replacement. Presenting a token that was already consumed ends the whole login.',
  response: refreshResponses,
  body: {
    type: 'object',
    required: ['refreshToken'],
    properties: { refreshToken: { type: 'string', minLength: 1, maxLength: 256 } }
  }
};

export const logoutSchema = {
  tags: ['auth'],
  summary: 'End the login',
  description: 'Ends the login the refresh token belongs to; the session tokens of that login stop working for writes.',
  response: logoutResponses,
  body: {
    type: 'object',
    required: ['refreshToken'],
    properties: { refreshToken: { type: 'string', minLength: 1, maxLength: 256 } }
  }
};

export const resetSchema = {
  tags: ['auth'],
  summary: 'Reset the player',
  description: 'Destroys the signed-in pilot\'s account and everything it owns, on every device; there is no undo. Takes no body: only the token\'s own pilot can be reset. Afterwards its access and refresh tokens are refused with 401, and the next sign-in with the same account, email or device creates a new pilot.',
  security: SECURITY,
  response: resetResponses,
  body: { type: ['object', 'null'], maxProperties: 0 }
};

export const linkEmailSchema = {
  tags: ['auth'],
  summary: 'Link an email and password to the guest (development only)',
  description: 'Development only: the route is not registered in production. Needs the guest\'s access token.',
  security: SECURITY,
  response: linkEmailResponses,
  body: {
    type: 'object',
    required: ['email', 'password'],
    properties: {
      email: { type: 'string', format: 'email' },
      password: { type: 'string', minLength: 6 },
      callsign: { type: 'string', minLength: 3 }
    }
  }
};

export const devLoginSchema = {
  tags: ['auth'],
  summary: 'Dev login (development only)',
  description: 'Development only: the route is not registered in production. Mints a real token for a persisted pilot (created on first use) so the dev client and the engine exercise the same code paths as production sessions.',
  response: devLoginResponses,
  querystring: {
    type: 'object',
    properties: {
      callsign: { type: 'string', default: 'DevPilot', minLength: 1 },
      latitude: { type: 'string', default: String(DEFAULT_HARBOR.latitude), pattern: '^-?\\d+(\\.\\d+)?$' },
      longitude: { type: 'string', default: String(DEFAULT_HARBOR.longitude), pattern: '^-?\\d+(\\.\\d+)?$' },
      h3: { type: 'string', default: DEFAULT_HARBOR.h3Index, maxLength: 15 }
    }
  }
};
