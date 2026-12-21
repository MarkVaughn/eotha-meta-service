import {
  VALIDATION_CODE, captainAwardFields, crewEffects, gateForbidden, payoutFields, refused, tokenProperty
} from './common.js';
import {
  DOCKED_RECEIPT_CODES, apiError, array, boolean, claimKeyUnavailable, integer, nullable, object, standardErrors, string
} from './shared.js';

// Answer schemas of the chart routes (src/routes/game/charts.js; see src/schemas/shared.js for the rules).

const soldAt = nullable({ type: 'string', description: 'ISO 8601; null until the chart is sold.' });
const survey = {
  type: 'object',
  additionalProperties: true,
  description: 'The survey the engine signed: the proto-JSON of eotha-contracts\' PlanetarySurvey.'
};

const planetFields = {
  planetId: string,
  systemH3: string,
  completedAtMs: integer,
  signature: string,
  sold: boolean,
  soldAt,
  discoveredAt: nullable(string)
};
const planetRequired = ['planetId', 'systemH3', 'completedAtMs', 'signature', 'sold', 'soldAt', 'discoveredAt'];

const systemView = object({
  systemH3: string,
  totalBodiesCharted: integer,
  chartedAtMs: integer,
  signature: string,
  systemDigest: nullable({ type: 'string', description: 'Base64.' }),
  sold: boolean,
  soldAt,
  discoveredAt: nullable(string)
}, { required: ['systemH3', 'totalBodiesCharted', 'chartedAtMs', 'signature', 'systemDigest', 'sold', 'soldAt', 'discoveredAt'] });

const wrongPilot = { ...apiError, description: 'The chart is another pilot\'s or badly signed (no code).' };

export const schemas = [];

export const registerPlanetResponses = {
  200: object({
    registered: boolean,
    planetId: string,
    ...captainAwardFields
  }, { required: ['registered', 'planetId'], description: 'The captain XP fields are present only when the chart is new.' }),
  ...standardErrors({ validated: true }),
  403: wrongPilot,
  409: refused('The chart is older than the one registered (error STALE_CHART_KEY) or that one is sold (error CHART_ALREADY_SOLD).'),
  503: claimKeyUnavailable
};

export const claimSystemResponses = {
  200: object(
    { claimed: boolean, systemH3: string, ...captainAwardFields },
    { required: ['claimed', 'systemH3', 'xpGained', 'currentLevel', 'traitPointsAvailable'] }
  ),
  ...standardErrors({ validated: true }),
  403: wrongPilot,
  409: refused('The pilot has claimed this system already (error SYSTEM_ALREADY_CLAIMED).'),
  503: claimKeyUnavailable
};

export const inventoryResponses = {
  200: object({
    planetCharts: array(object(planetFields, { required: planetRequired }), { description: 'Oldest first, without their surveys.' }),
    systemCharts: array(systemView)
  }, { required: ['planetCharts', 'systemCharts'] }),
  ...standardErrors()
};

export const queryResponses = {
  200: object({
    ...planetFields,
    survey,
    systemChart: { ...nullable(systemView), description: 'With systemH3: the system chart, or null when only planets are charted.' },
    planetCharts: array(object({ ...planetFields, survey }, { required: [...planetRequired, 'survey'] }),
      { description: 'With systemH3: the planets charted there.' })
  }, {
    required: ['systemH3'],
    description: 'With planetId: that planet chart and its survey. With systemH3: systemH3, systemChart and planetCharts.'
  }),
  ...standardErrors({ validated: true }),
  404: { ...apiError, description: 'No such chart registered (no code).' }
};

export const sellResponses = {
  200: object({
    sold: boolean,
    rewardCredits: integer,
    newBalance: integer,
    ...payoutFields,
    docking: { $ref: 'CrewDocking#' },
    crew_morale: { ...crewEffects, description: 'Present when the sale or the dock moved the crew.' },
    token: tokenProperty
  }, { required: ['sold', 'rewardCredits', 'newBalance', 'grossCredits', 'crewShareCredits', 'netCredits', 'crewPayouts', 'docking'] }),
  ...standardErrors({ validated: true }),
  400: refused('The request failed validation, or did not name exactly one of planetId and systemH3.', [VALIDATION_CODE]),
  403: gateForbidden('The docked receipt is missing, not this pilot\'s, expired or for another station.',
    [...DOCKED_RECEIPT_CODES, 'docked_receipt_wrong_station']),
  404: { ...apiError, description: 'No such chart registered (no code).' },
  409: { ...apiError, description: 'The chart has already been sold (no code).' },
  503: claimKeyUnavailable
};
