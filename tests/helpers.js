// Shared test setup. Import this module before anything from ../src so the environment is in place.
//
// Tests run against a real PostgreSQL database through Prisma (DATABASE_URL, schema applied with
// `prisma db push`) and sign with throwaway Ed25519 keypairs generated per test process, so they
// need neither keys/private.pem nor any state from a previous run. There are two, as in production:
// the login key signs access tokens, and a separate claim key stands in for the engine's.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { DockableKind, DockClass, SecurityLevel, Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import { crewBoardClock } from '../src/lib/crew-board-clock.js';
import { appRateLimitOptions } from '../src/config/rate-limit.js';
import { auditAnswers } from './answer-checks.js';

const dbName = new URL(process.env.DATABASE_URL ?? 'postgresql://localhost/').pathname.slice(1);
if (!dbName.endsWith('_test')) {
  throw new Error(
    `Refusing to run tests against database "${dbName}": set DATABASE_URL to a dedicated database whose name ends in "_test".`
  );
}

// The env schema defaults NODE_ENV to production, which would hide the development-only routes
// (POST /ship/dev/passengers) these tests exercise. CI sets it; a bare `pnpm test` must not differ.
process.env.NODE_ENV ||= 'test';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const keysDir = mkdtempSync(join(tmpdir(), 'eotha-test-keys-'));
writeFileSync(join(keysDir, 'private.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }));
writeFileSync(join(keysDir, 'public.pem'), publicKey.export({ format: 'pem', type: 'spki' }));
process.env.KEYS_DIR = keysDir;
// env.js defaults an unset NODE_ENV to production, which would hide the dev-only routes under test.
process.env.NODE_ENV = 'test';
// A test file signs in far more pilots from one address than a real client; tests/rate-limit.test.js covers the limits.
appRateLimitOptions.enabled = false;

// The engine holds the private half; the meta service is configured with only the raw public key.
const claimPair = generateKeyPairSync('ed25519');
process.env.CLAIM_PUBLIC_KEY = claimPair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
delete process.env.CLAIM_PUBLIC_KEY_FILE;
// The internal RTSE route deliberately uses a separate workload credential, never a player bearer.
export const INTERNAL_RTSE_CREDENTIAL = 'test-only-rtse-workload-credential-0123456789';
process.env.INTERNAL_RTSE_CREDENTIAL = INTERNAL_RTSE_CREDENTIAL;
export const internalRtseHeaders = { 'x-eotha-workload-credential': INTERNAL_RTSE_CREDENTIAL };

// The meta-service's own voucher key (Station Intel): a separate pair again, the public half is what the engine holds.
const voucherPair = generateKeyPairSync('ed25519');
const voucherKeyFile = join(keysDir, 'voucher.pem');
writeFileSync(voucherKeyFile, voucherPair.privateKey.export({ format: 'pem', type: 'pkcs8' }));
process.env.INTEL_VOUCHER_PRIVATE_KEY_FILE = voucherKeyFile;
process.env.INTEL_VOUCHER_KEY_ID = 'test-voucher-key';
export const voucherPublicKey = voucherPair.publicKey;
export const VOUCHER_KEY_ID = 'test-voucher-key';

export { keysDir };
// Stands in for the RTSE, which signs the claims and chart keys the meta service verifies.
export const rtseKey = claimPair.privateKey;
// The login token key. It must never verify engine claims.
export const loginKey = privateKey;
export const app = (await import('../src/app.js')).default;
// Every answer a suite gets from these route groups is checked against the schema the route declares (nothing dropped by
// serialisation, no field, type or status the schema does not name). The groups not listed are proved by
// tests/*-answers.test.js with expectConforms.
export const AUDITED_TAGS = Object.freeze([
  'session', 'trade', 'missions', 'charts', 'cargo', 'refine', 'npc', 'factions', 'catalog', 'expeditions', 'combat', 'intel', 'customs', 'megastructures', 'casino'
]);
auditAnswers(app, AUDITED_TAGS);

// Stops the crew board's clock for this test file and returns the time it reads. A board generated with that time is
// the one the routes serve, however long the test takes or however close a window boundary is.
export function pinCrewBoard() {
  const nowMs = Date.now();
  crewBoardClock.now = () => nowMs;
  return nowMs;
}

export const json = (res) => JSON.parse(res.body);

// Verifier double: stands in for Play Integrity / App Attest, whose real credentials are not
// available to tests. It accepts exactly one token.
export const GOOD_ATTESTATION = 'attested-device';
export const attestationDouble = {
  platform: 'play-integrity',
  verify: async ({ token }) => (token === GOOD_ATTESTATION ? { ok: true } : { ok: false, reason: 'double refused' })
};
app.attestation.register(attestationDouble);
export const attestationHeaders = {
  'x-attestation-platform': 'play-integrity',
  'x-attestation-token': GOOD_ATTESTATION
};

// Built from parts so the literal never looks like a committed credential.
export const PASSWORD = ['correct', 'horse', 'battery', 'staple'].join('-');

// Registration and email linking are routed only in development, so tests reach them on a server of their own,
// over the same database and keys as the app.
let devAuthApp;
async function buildDevAuthApp() {
  const load = async (path) => (await import(path)).default;
  const server = (await import('fastify')).default();
  await server.register(await load('../src/plugins/prisma.js'));
  await server.register(await load('../src/plugins/security.js'), { keysDir });
  await server.register(await load('../src/plugins/attestation.js'));
  await server.register(await load('../src/plugins/identity.js'));
  await server.register(await load('../src/routes/auth/index.js'), { prefix: '/auth', unverifiedEmail: true });
  await server.ready();
  server.attestation.register(attestationDouble);
  return server;
}
const injectDevAuth = async (options) => (await (devAuthApp ??= buildDevAuthApp())).inject(options);

/** POST /auth/register with `headers` (attested by default). */
export const register = (payload, headers = attestationHeaders) =>
  injectDevAuth({ method: 'POST', url: '/auth/register', headers, payload });

/** POST /auth/link/email as `session` (anything with a `token`; omit it to call without one). */
export function linkEmail(session, payload) {
  const headers = session ? { authorization: `Bearer ${session.token}` } : {};
  return injectDevAuth({ method: 'POST', url: '/auth/link/email', headers, payload });
}

const created = [];

/** Registers a player id created outside newPilot (e.g. a guest) for cleanup by closeApp. */
export const track = (id) => created.push(id);

/**
 * Registers and logs in a fresh pilot through the auth endpoints. A registered account starts with
 * ACCOUNT_STARTING_CREDITS; most tests want a blank balance to assert exact amounts against, so the
 * balance is cleared unless `keepStartingCredits` is set.
 */
export async function newPilot(prefix = 'Pilot', { keepStartingCredits = false } = {}) {
  const suffix = randomBytes(5).toString('hex');
  const callsign = `${prefix}-${suffix}`;
  const email = `${callsign.toLowerCase()}@example.test`.replace(/[^a-z0-9@.+-]/g, '');
  const reg = await register({
    email, password: PASSWORD, callsign, latitude: 37.7749, longitude: -122.4194, h3Index: '8828308281fffff',
    deviceId: 'login-test-device-id'
  });
  if (reg.statusCode !== 201) throw new Error(`register failed: ${reg.statusCode} ${reg.body}`);
  const { id } = json(reg);
  created.push(id);
  if (!keepStartingCredits) await app.prisma.player.update({ where: { id }, data: { credits: 0 } });
  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: attestationHeaders,
    payload: { email, password: PASSWORD, deviceId: 'login-test-device-id' }
  });
  if (login.statusCode !== 200) throw new Error(`login failed: ${login.statusCode} ${login.body}`);
  const { token } = json(login);
  return { id, email, callsign, token, headers: { authorization: `Bearer ${token}` } };
}

/** Sets the captain skills (trait ids) and pilot quirk of `pilot`, creating its ship and captain first. */
export async function giveSkills(pilot, skills, quirkId = null) {
  await call(pilot, 'GET', '/ship/loadout');
  await app.prisma.captain.update({ where: { playerId: pilot.id }, data: { unlockedTraits: skills, ...(quirkId && { quirkId }) } });
}

/** ComponentType enum numbers (eotha-contracts ship.proto) the engine catalogs: HULL (1) through SENSORS (11), and HARVESTER (13). */
export const CATALOGED_COMPONENT_TYPES = Object.freeze([...Array.from({ length: 11 }, (_, i) => i + 1), 13]);
/** A catalog stocking every cataloged component type up to tier 5. */
const FULL_STOCK = CATALOGED_COMPONENT_TYPES.map((componentType) => ({ componentType, maxTier: 5 }));
/** The QualityGrade bitmask of CHEAP (1), BASIC (2) and ARTISAN (3): bits 1 to 3. */
export const ALL_GRADES_MASK = 0b1110;
/** Every LocationType number (eotha-contracts sector.proto), DOCKING_CONCOURSE (1) to OFFICIAL_BUILDING (9), ascending. */
export const ALL_STATION_ROOMS = Object.freeze(Array.from({ length: 9 }, (_, i) => i + 1));

/**
 * A docked receipt signed the way the engine signs it (eotha-contracts `DockedReceipt`): Ed25519 over
 * the domain, then the length-prefixed pilot id, the 16 raw bytes of the station id, the
 * length-prefixed system cell, both times as u64 LE, the 16-byte nonce, the length-prefixed governing
 * faction (`''`, the default, is an independent station), the outfitting catalog (a u32 entry count, each entry's
 * u32 component type and u32 max tier, the u32 quality mask and the u32 Artisan cap) and the dock profile (V4: the
 * u32 enum numbers of `dockClass`, `dockableKind`, `wealth` and `securityLevel`) and the room list (V5: a u32 count, then
 * each u32 LocationType number of `stationRooms`, ascending). The default catalog is a dock that
 * stocks every component type the engine catalogs (the lander is not one) up to tier 5, in every grade, with no
 * Artisan cap, so a test that is not about stock buys anything; override `outfittingStock` (ascending by
 * `componentType`, as the engine signs it), `stockedQualityMask` or `artisanMaxTier` to narrow it. The default profile
 * is a comfortable colony orbital station (an infirmary, landers up to tier 3), high-security in faction space and
 * null-security in independent space, as the engine signs them; override any of the four to dock elsewhere. The default
 * dock has all nine rooms; override `stationRooms` (ascending, as the engine signs it) for fewer. The dock has no
 * refiner and sells no ore; give `refinerYieldBp` or `oreOffers` for those. The bytes are assembled
 * here, not with src/lib/docked-receipt.js, so the verifier is checked against an independent
 * encoder. `overrides` replace any field before signing; pass `signer` to sign with another key.
 * `pilot` is a newPilot() result, a guest session, or a bare player id.
 */
export function dockedReceipt(pilot, overrides = {}, signer = rtseKey) {
  const nowMs = Date.now();
  const receipt = {
    pilotId: typeof pilot === 'string' ? pilot : (pilot.id ?? pilot.player.id),
    dockedEntityId: randomUUID(),
    systemH3: '8828308281fffff',
    dockedAtMs: nowMs - 2_000,
    issuedAtMs: nowMs,
    nonce: randomBytes(16).toString('base64'),
    controllingFactionId: '',
    outfittingStock: FULL_STOCK.map((entry) => ({ ...entry })),
    stockedQualityMask: ALL_GRADES_MASK,
    artisanMaxTier: 0,
    dockClass: DockClass.DOCK_CLASS_ORBITAL_STATION,
    dockableKind: DockableKind.DOCKABLE_KIND_COLONY,
    wealth: Wealth.WEALTH_COMFORTABLE,
    securityLevel: overrides.controllingFactionId ? SecurityLevel.SECURITY_LEVEL_HIGH : SecurityLevel.SECURITY_LEVEL_NULL,
    stationRooms: [...ALL_STATION_ROOMS],
    ...overrides
  };
  const u32 = (value) => {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(value);
    return buf;
  };
  const str = (value) => {
    const bytes = Buffer.from(value, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32LE(bytes.length);
    return Buffer.concat([len, bytes]);
  };
  const u64 = (value) => {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(BigInt(value));
    return buf;
  };
  const payload = Buffer.concat([
    Buffer.from('EOTHA_DOCKED_RECEIPT_V5', 'ascii'),
    str(receipt.pilotId),
    Buffer.from(receipt.dockedEntityId.replaceAll('-', ''), 'hex'),
    str(receipt.systemH3),
    u64(receipt.dockedAtMs),
    u64(receipt.issuedAtMs),
    Buffer.from(receipt.nonce, 'base64'),
    str(receipt.controllingFactionId),
    u32(receipt.outfittingStock.length),
    ...receipt.outfittingStock.map((entry) => Buffer.concat([u32(entry.componentType), u32(entry.maxTier)])),
    u32(receipt.stockedQualityMask),
    u32(receipt.artisanMaxTier),
    u32(receipt.dockClass),
    u32(receipt.dockableKind),
    u32(receipt.wealth),
    u32(receipt.securityLevel),
    u32(receipt.stationRooms.length),
    ...receipt.stationRooms.map((room) => u32(room)),
    ...(receipt.refinerYieldBp === undefined ? [] : [u32(receipt.refinerYieldBp)]),
    ...(receipt.oreOffers?.length
      ? [u32(receipt.oreOffers.length), ...receipt.oreOffers.map((offer) => Buffer.concat([
        str(offer.resourceType), u32(offer.grade), u32(offer.purityBp), u32(offer.unitsMilli), u64(offer.priceMillicreditsPerM3)
      ]))]
      : [])
  ]);
  return { ...receipt, signature: overrides.signature ?? sign(null, payload, signer).toString('base64') };
}

/**
 * A hail receipt the engine signs at a guild shipyard (eotha-contracts 1.45.0 `StationHailReceipt`, domain
 * EOTHA_HAIL_RECEIPT_V1), the bytes assembled here rather than with src/lib/hail-receipt.js: intent REQUEST_BERTH (5), no
 * governing faction, issued now at a fresh yard. `overrides` replace any field before signing; pass `signer` to sign
 * with another key.
 */
export function berthHailReceipt(pilot, overrides = {}, signer = rtseKey) {
  const receipt = {
    pilotId: typeof pilot === 'string' ? pilot : (pilot.id ?? pilot.player.id),
    stationEntityId: randomUUID(),
    systemH3: '8828308281fffff',
    controllingFactionId: '',
    hailIntent: 5,
    issuedAtMs: Date.now(),
    nonce: randomBytes(16).toString('base64'),
    ...overrides
  };
  const u32 = (value) => {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(value);
    return buf;
  };
  const str = (value) => Buffer.concat([u32(Buffer.byteLength(value)), Buffer.from(value, 'utf8')]);
  const u64 = (value) => {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(BigInt(value));
    return buf;
  };
  const payload = Buffer.concat([
    Buffer.from('EOTHA_HAIL_RECEIPT_V1', 'ascii'),
    str(receipt.pilotId),
    Buffer.from(receipt.stationEntityId.replaceAll('-', ''), 'hex'),
    str(receipt.systemH3),
    str(receipt.controllingFactionId),
    u32(receipt.hailIntent),
    u64(receipt.issuedAtMs),
    Buffer.from(receipt.nonce, 'base64')
  ]);
  return { ...receipt, signature: overrides.signature ?? sign(null, payload, signer).toString('base64') };
}

/**
 * Buys `pilot` a berth permit at the guild shipyard `stationId` the way a client does, before docking: POST
 * /game/dock/berth with a fresh hail receipt of the yard. A docking there that completes from now on (within the hour)
 * is covered.
 */
export const buyBerth = (pilot, stationId) =>
  call(pilot, 'POST', '/game/dock/berth', { hailReceipt: berthHailReceipt(pilot, { stationEntityId: stationId }) });

/**
 * An undock receipt signed the way the engine signs it (eotha-contracts `UndockReceipt`, domain
 * EOTHA_UNDOCK_RECEIPT_V1), the bytes assembled here rather than with src/lib/undock-receipt.js. The default is a cast-off
 * from a fresh independent station a second ago, after a dock 30 s earlier. `overrides` replace any field before
 * signing; pass `signer` to sign with another key.
 */
export function undockReceipt(pilot, overrides = {}, signer = rtseKey) {
  const nowMs = Date.now();
  const receipt = {
    pilotId: typeof pilot === 'string' ? pilot : (pilot.id ?? pilot.player.id),
    stationEntityId: randomUUID(),
    systemH3: '8828308281fffff',
    dockedAtMs: nowMs - 32_000,
    undockedAtMs: nowMs - 2_000,
    nonce: randomBytes(16).toString('base64'),
    controllingFactionId: '',
    outfittingStock: FULL_STOCK.map((entry) => ({ ...entry })),
    stockedQualityMask: ALL_GRADES_MASK,
    artisanMaxTier: 0,
    ...overrides
  };
  const u32 = (value) => {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(value);
    return buf;
  };
  const str = (value) => {
    const bytes = Buffer.from(value, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32LE(bytes.length);
    return Buffer.concat([len, bytes]);
  };
  const u64 = (value) => {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(BigInt(value));
    return buf;
  };
  const payload = Buffer.concat([
    Buffer.from('EOTHA_UNDOCK_RECEIPT_V1', 'ascii'),
    str(receipt.pilotId),
    Buffer.from(receipt.stationEntityId.replaceAll('-', ''), 'hex'),
    str(receipt.systemH3),
    u64(receipt.dockedAtMs),
    u64(receipt.undockedAtMs),
    Buffer.from(receipt.nonce, 'base64'),
    str(receipt.controllingFactionId)
  ]);
  return { ...receipt, signature: overrides.signature ?? sign(null, payload, signer).toString('base64') };
}

const MISSION_TYPE_NUMBERS = { MISSION_TYPE_PASSAGE: 1, MISSION_TYPE_RESEARCH: 2, MISSION_TYPE_GATHER: 3, MISSION_TYPE_CHARTING: 4, MISSION_TYPE_CONVOY_ESCORT: 5, MISSION_TYPE_BOUNTY: 6, MISSION_TYPE_RESCUE_PASSAGE: 7, MISSION_TYPE_BORDER_SKIRMISH: 8, MISSION_TYPE_OPEN_ASSAULT: 9 };
const OFFER_WINDOW_MS = 30 * 60_000;
const VISIBILITY_NUMBERS = { MISSION_VISIBILITY_UNSPECIFIED: 0, MISSION_VISIBILITY_OVERT: 1, MISSION_VISIBILITY_COVERT: 2 };
const ARCHETYPE_NUMBERS = Object.fromEntries([
  'UNSPECIFIED', 'DIPLOMAT_ESCORT', 'SABOTEUR_INSERTION', 'SYNDICATE_EXTRACTION', 'STRATEGIC_RECON',
  'FORBIDDEN_PLANET_SURVEY', 'ARMS_DELIVERY', 'ILLEGAL_CARGO_SMUGGLE', 'TRAITOR_DEFECTOR_OP'
].map((name, index) => [`MISSION_ARCHETYPE_${name}`, index]));

/**
 * A mission offer signed the way the engine signs it (eotha-contracts `MissionOffer.signature`):
 * Ed25519 over the domain and every field in proto order, strings length-prefixed, integers little
 * endian, the coordinates as their IEEE-754 bits. As with dockedReceipt, the bytes are assembled
 * here rather than with src/lib/mission-offer.js. The default is a two-passenger passage offered
 * now at a fresh dock; its coordinates are ones the JSON column does not keep exactly. `overrides`
 * replace any field before signing (an `offered_at_ms` alone moves the expiry with it); pass
 * `signer` to sign with another key. `pilot` is a newPilot() result or a bare player id.
 */
export function signedOffer(pilot, overrides = {}, signer = rtseKey) {
  const offeredAtMs = overrides.offered_at_ms ?? Date.now();
  const offer = {
    mission_id: randomUUID(),
    type: 'MISSION_TYPE_PASSAGE',
    title: 'Passage to SYS-3082A9 I Station in SYS-3082A9 System',
    description: 'Ferry 2 passengers from the SYS-308283 System to SYS-3082A9 I Station, 2 systems out.',
    origin_station_id: randomUUID(),
    origin_system_h3: '8828308283fffff',
    destination_station_id: randomUUID(),
    destination_system_h3: '88283082a9fffff',
    destination_node_h3: '8c283082a9001ff',
    destination_lat: 37.716557269075864,
    destination_lng: -122.41941550000001,
    distance_hexes: 2,
    required_berths: 2,
    duration_limit_ms: 600_000,
    reward_credits: 2500,
    reputation_change: 5,
    faction_id: 'independent',
    expires_at_ms: offeredAtMs + OFFER_WINDOW_MS,
    offered_at_ms: offeredAtMs,
    pilot_id: typeof pilot === 'string' ? pilot : pilot.id,
    ...overrides
  };
  const str = (value) => {
    const bytes = Buffer.from(value, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32LE(bytes.length);
    return Buffer.concat([len, bytes]);
  };
  const num = (write, size) => (value) => {
    const buf = Buffer.alloc(size);
    buf[write](value);
    return buf;
  };
  const u32 = num('writeUInt32LE', 4);
  const i32 = num('writeInt32LE', 4);
  const f64 = num('writeDoubleLE', 8);
  const u64 = (value) => num('writeBigUInt64LE', 8)(BigInt(value));
  const visibility = typeof offer.visibility === 'number' ? offer.visibility : (VISIBILITY_NUMBERS[offer.visibility] ?? 0);
  const archetype = typeof offer.archetype === 'number' ? offer.archetype : (ARCHETYPE_NUMBERS[offer.archetype] ?? 0);
  const payload = Buffer.concat([
    Buffer.from(`EOTHA_MISSION_OFFER_V${visibility ? 2 : 1}`, 'ascii'),
    str(offer.pilot_id),
    u64(offer.offered_at_ms),
    str(offer.mission_id),
    u32(MISSION_TYPE_NUMBERS[offer.type]),
    str(offer.title),
    str(offer.description),
    str(offer.origin_station_id),
    str(offer.origin_system_h3),
    str(offer.destination_station_id),
    str(offer.destination_system_h3),
    str(offer.destination_node_h3),
    f64(offer.destination_lat),
    f64(offer.destination_lng),
    u32(offer.distance_hexes),
    u32(offer.required_berths),
    u64(offer.duration_limit_ms),
    u64(offer.reward_credits),
    i32(offer.reputation_change),
    str(offer.faction_id),
    u64(offer.expires_at_ms),
    // Only an assault offer signs the standing it needs.
    ...(['MISSION_TYPE_BORDER_SKIRMISH', 'MISSION_TYPE_OPEN_ASSAULT'].includes(offer.type)
      ? [i32(offer.required_standing_score ?? 0)]
      : []),
    // Only a gather offer signs the suffix.
    ...(offer.type === 'MISSION_TYPE_GATHER'
      ? [
          str(offer.resource_type), u32(offer.min_grade), u32(offer.quantity_m3), str(offer.source_body_id),
          str(offer.source_system_h3), str(offer.source_node_h3), f64(offer.source_lat), f64(offer.source_lng)
        ]
      : []),
    ...(visibility ? [
      u32(visibility), u32(archetype), str(offer.opposed_faction_id ?? ''), i32(offer.opposed_reputation_change ?? 0),
      u64(offer.clandestine_bonus_credits ?? 0), Buffer.from([offer.carries_contraband_or_operative ? 1 : 0]),
      str(offer.required_flying_colors_faction_id ?? '')
    ] : []),
    // A classified offer signs its lead id and the 16 nonce bytes last.
    ...(offer.intel_lead_id ? [str(offer.intel_lead_id), Buffer.from(offer.unlock_voucher_nonce, 'base64')] : [])
  ]);
  return { ...offer, signature: overrides.signature ?? sign(null, payload, signer).toString('base64') };
}

/** A docked receipt for `pilot` at the dock `offer` was made at (see dockedReceipt). */
export const receiptAtOrigin = (pilot, offer, overrides = {}) =>
  dockedReceipt(pilot, { dockedEntityId: offer.origin_station_id, systemH3: offer.origin_system_h3, ...overrides });

export const call = (pilot, method, url, payload) => app.inject({ method, url, headers: pilot.headers, payload });

/**
 * A fresh docked receipt for a docking the crew have already been credited with, so a sale made with it moves no
 * flight time, shore leave or stipend. It keeps the ship's last recorded dock, or records one if there is none.
 */
export async function spentDockReceipt(pilot) {
  await call(pilot, 'GET', '/ship/loadout');
  const ship = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
  const dockedAtMs = Number(ship.lastCrewDockedAtMs ?? Date.now() - 2_000);
  await app.prisma.spaceship.update({ where: { id: ship.id }, data: { lastCrewDockedAtMs: BigInt(dockedAtMs) } });
  return dockedReceipt(pilot, { dockedAtMs });
}

export const credits = async (pilot) => json(await call(pilot, 'GET', '/game/credits')).credits;

export const setCredits = (pilot, value) =>
  app.prisma.player.update({ where: { id: pilot.id }, data: { credits: value } });

/**
 * Puts a crew member aboard `pilot`'s active ship directly (no signing bonus, no board): a Novice Chef
 * with the plain quirk Q01 unless `overrides` say otherwise. Pass `status: 'STANDBY'` with
 * `spaceshipId: null` for one on Harbor Standby.
 */
export async function addCrew(pilot, overrides = {}) {
  await call(pilot, 'GET', '/ship/loadout'); // creates the ship row
  const ship = await app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true } });
  return app.prisma.crewMember.create({
    data: {
      playerId: pilot.id,
      spaceshipId: ship.id,
      name: 'Test Crew',
      crewClass: 'CHEF',
      rank: 'NOVICE',
      quirkId: 'Q01',
      wageShareBp: 500,
      homeFactionId: 'independent',
      hiredAtStationId: randomUUID(),
      ...overrides
    }
  });
}

/** Deletes the pilots created by newPilot (their rows cascade) and closes the app. */
export async function closeApp() {
  await app.prisma.player.deleteMany({ where: { id: { in: created.splice(0) } } });
  if (devAuthApp) await (await devAuthApp).close();
  await app.close();
}
