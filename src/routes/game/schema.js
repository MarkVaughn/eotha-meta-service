import { createSessionResponses, getSessionResponses } from '../../schemas/session.js';
import { SECURITY } from '../../schemas/shared.js';

export const getSessionSchema = {
  tags: ['session'],
  summary: 'The pilot\'s game session',
  description: 'The realtime engine the pilot is assigned to and whether the session is connected. 404 before the first POST /game/session.',
  security: SECURITY,
  response: getSessionResponses
};

export const createSessionSchema = {
  tags: ['session'],
  summary: 'Open a game session',
  description: 'Creates the pilot\'s game session or resets it, assigning `rtseHost` (the service\'s default when not sent).',
  security: SECURITY,
  body: {
    type: 'object',
    properties: {
      rtseHost: { type: 'string' }
    }
  },
  response: createSessionResponses
};
