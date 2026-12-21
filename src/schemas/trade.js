import { TRADE_RESOURCES } from '../config/trade.js';
import { apiError, array, dictionary, enumOf, errorBody, integer, object, standardErrors, string } from './shared.js';

// Answer schemas of the harbor trade routes (src/routes/game/trade.js; see src/schemas/shared.js for the rules).

const trade = object({
  id: string,
  playerId: string,
  resource: enumOf(TRADE_RESOURCES),
  quantity: integer,
  unitPrice: integer,
  total: integer,
  createdAt: { type: 'string', description: 'ISO 8601.' }
}, { required: ['id', 'playerId', 'resource', 'quantity', 'unitPrice', 'total', 'createdAt'] });

export const schemas = [];

export const pricesResponses = {
  200: object({ prices: dictionary(integer, { description: 'Credits per unit, by resource.' }) }, { required: ['prices'] }),
  ...standardErrors()
};

export const creditsResponses = {
  200: object({ credits: integer }, { required: ['credits'] }),
  ...standardErrors()
};

export const tradesResponses = {
  200: object({ trades: array(trade, { description: 'The last 50 sales, newest first.' }) }, { required: ['trades'] }),
  ...standardErrors()
};

export const sellResponses = {
  200: object({ trade, credits: { type: 'integer', description: 'The balance after the sale.' } }, { required: ['trade', 'credits'] }),
  ...standardErrors({ validated: true }),
  404: { ...apiError, description: 'The pilot has no space harbor (no code).' },
  409: errorBody({ available: { type: 'integer', description: 'The stock the harbor holds.' } }, {
    description: 'The harbor stock does not cover the sale (no code).'
  })
};
