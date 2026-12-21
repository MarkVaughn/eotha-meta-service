import { array, boolean, claimKeyUnavailable, errorBody, integer, object, standardErrors, string } from './shared.js';

// Answer schemas of the undock route (src/routes/game/undock.js; see src/schemas/shared.js for the rules).

export const schemas = [];

export const undockResponses = {
  200: {
    ...object({
      undocked_at_ms: { ...integer, description: 'When the ship cast off, Unix time in milliseconds, from the receipt.' },
      departed_crew: {
        ...array(string),
        description: 'The ids of the crew who left at the cast-off (the FLAKY departure roll); they are gone from the ship and from the token. On a replay, the ones who left when the receipt was first applied.'
      },
      replayed: { ...boolean, description: 'True when the receipt had been applied before: nothing changed and the first answer is repeated.' },
      token: { type: 'string', description: 'The session token re-signed with the ship\'s attributes now that the departed crew are gone.' }
    }, { required: ['undocked_at_ms', 'departed_crew', 'replayed', 'token'] }),
    description: 'The undock receipt is applied (or was applied before).'
  },
  ...standardErrors({ validated: true }),
  403: errorBody({}, {
    description: 'The undock receipt is not this pilot\'s or not signed by the engine, or a first application came too late (older than 15 minutes), too early (from the future beyond the clock skew) or from a docking that completed after the cast-off. Nothing changes.',
    codes: ['undock_receipt_invalid', 'undock_receipt_expired']
  }),
  503: claimKeyUnavailable
};
