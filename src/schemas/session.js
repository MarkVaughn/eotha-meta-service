import { boolean, object, standardErrors, apiError, string } from './shared.js';

// Answer schemas of /game/session (src/routes/game/index.js; see src/schemas/shared.js for the rules).

const session = object({
  id: string,
  playerId: string,
  rtseHost: { type: 'string', description: 'The realtime engine the pilot is assigned to.' },
  connected: boolean,
  updatedAt: { type: 'string', description: 'ISO 8601.' }
}, { description: 'The pilot\'s game session.' });

export const schemas = [];

export const getSessionResponses = {
  200: session,
  ...standardErrors({ validated: false }),
  404: { ...apiError, description: 'The pilot has no game session yet (no code).' }
};

export const createSessionResponses = {
  200: session,
  ...standardErrors({ validated: true })
};
