import { readFileSync } from 'node:fs';

// The OpenAPI document of the meta-service (OpenAPI 3.1), generated from the routes' schemas by @fastify/swagger and
// exported to openapi/meta-service.openapi.json by scripts/export-openapi.js. CI fails when that file differs from what
// the code generates.
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

/** The route groups, one per tag. The routes no client calls (/health, /ready and the JWKS) are listed without a tag. */
export const OPENAPI_TAGS = Object.freeze([
  { name: 'auth', description: 'Sign in, session refresh, logout and player reset.' },
  { name: 'ship', description: 'The pilot\'s ship: loadout, upgrades, repairs and exotic blueprints.' },
  { name: 'crew', description: 'Crew aboard, the hiring board, standby and the infirmary.' },
  { name: 'captain', description: 'The captain: progression, traits and rest.' },
  { name: 'captain-retirement', description: 'Retirement, succession and Legacy Doctrines.' },
  { name: 'onboarding', description: 'The pilot\'s first-run story.' },
  { name: 'dock', description: 'Docking: berth permits and station services entered at a dock.' },
  { name: 'undock', description: 'Casting off from a station.' },
  { name: 'session', description: 'The pilot\'s game session and the realtime engine it is assigned to.' },
  { name: 'trade', description: 'Selling harbor stock, and the credit balance.' },
  { name: 'missions', description: 'Accepting, completing and abandoning missions, lockouts and customs seizures.' },
  { name: 'charts', description: 'Planet and system charts.' },
  { name: 'cargo', description: 'The hold: leases, manifests, sales, ore purchases and export clearance.' },
  { name: 'refine', description: 'Station refiners.' },
  { name: 'npc', description: 'Settlements with NPC ships: ransoms, trades and rescues.' },
  { name: 'factions', description: 'Colors, Paragon standing and mining permits.' },
  { name: 'catalog', description: 'The game tables a client copies.' },
  { name: 'expeditions', description: 'Planetary expeditions.' },
  { name: 'combat', description: 'Combat outcome settlement.' },
  { name: 'intel', description: 'The station intel terminal and guild shipyard leads.' },
  { name: 'customs', description: 'Customs fines.' },
  { name: 'megastructures', description: 'Megastructure trails (the journal and the engine\'s trail claims) and the shellworld\'s terms.' },
  { name: 'casino', description: 'The casino ringworld\'s terms, race, grand leave, loan and card table.' }
]);

export const swaggerOptions = {
  openapi: {
    openapi: '3.1.0',
    info: {
      title: 'Eotha meta-service',
      version,
      description: [
        'The request and answer shapes of the Eotha meta-service, the game\'s account, economy and progression service.',
        'Every answer a client must branch on is described, including the refusals: branch on the `code` of an error body,',
        'never on its wording. Routes that are only available in development (dev login, email registration and linking,',
        'the test passenger route) say so in their description. The engine\'s private control plane (/internal) is not part of this document.',
        'The records the engine signs and the client relays (docked, undock and hail receipts, mission offers) are described',
        'by eotha-contracts, not here.'
      ].join(' ')
    },
    servers: [{ url: 'http://localhost:3000', description: 'Local development' }],
    tags: OPENAPI_TAGS,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'The session token of a sign-in (token), as `Authorization: Bearer <token>`. A client behind a basic-auth tunnel may send it as the X-Eotha-Token header instead.'
        }
      }
    }
  },
  // A schema with an $id (registered by src/schemas/index.js) becomes components.schemas.<$id>, referenced by name.
  refResolver: {
    buildLocalReference: (json, baseUri, fragment, i) => json.$id || `def-${i}`
  },
  // The engine's control plane is private and not described here.
  transform: ({ schema, url }) => (url.startsWith('/internal/') ? { schema: { ...schema, hide: true }, url } : { schema, url })
};
