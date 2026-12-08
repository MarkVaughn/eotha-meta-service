import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { app, call, closeApp, credits, dockedReceipt, json, loginKey, newPilot, rtseKey, setCredits } from './helpers.js';
import { DOCKED_RECEIPT_MAX_SKEW_MS, DOCKED_RECEIPT_TTL_MS } from '../src/config/docking.js';
import { upgradeCost } from '../src/config/components.js';
import {
  canonicalDockedReceiptPayload,
  isDockedReceiptFresh,
  verifyDockedReceipt
} from '../src/lib/docked-receipt.js';

// The fixed vectors from eotha-contracts `scripts/check-docked-receipt-vector.js` (V5: the V4 layout, which ends with
// the signed dock profile, plus the signed room list): Ed25519 seed [7; 32], the seed the RTSE verifier tests use.
const COMMON_HEX =
  '454f5448415f444f434b45445f524543454950545f563507000000' +
  '70696c6f742d31' +
  '07070707-0707-4707-8707-070707070707'.replaceAll('-', '') +
  '0f000000' +
  '383832383330383238316666666666' +
  'c0164230a1010000' +
  'f9464230a1010000' +
  'ab'.repeat(16);
// A receipt at a comfortable, high-security trading orbital station governed by `beta` whose catalog is HULL 3,
// CARGO 3, ENGINES 5 in BASIC and ARTISAN (mask 0b1100, no Artisan cap); one at a thriving, null-security trading
// orbital station in an independent system, whose empty faction id signs as a zero length prefix, with HULL 3 and
// ENGINES 4 and Artisan work capped at tier 3; and one at a station that stocks nothing and has no known profile or
// rooms.
const BETA_STOCK = [{ componentType: 1, maxTier: 3 }, { componentType: 3, maxTier: 3 }, { componentType: 9, maxTier: 5 }];
const INDEPENDENT_STOCK = [{ componentType: 1, maxTier: 3 }, { componentType: 9, maxTier: 4 }];
// dockClass ORBITAL_STATION 1, dockableKind TRADING 3, wealth COMFORTABLE 2, securityLevel HIGH 1.
const BETA_PROFILE = { dockClass: 1, dockableKind: 3, wealth: 2, securityLevel: 1 };
// dockClass ORBITAL_STATION 1, dockableKind TRADING 3, wealth THRIVING 1, securityLevel NULL 3.
const INDEPENDENT_PROFILE = { dockClass: 1, dockableKind: 3, wealth: 1, securityLevel: 3 };
const NO_PROFILE = { dockClass: 0, dockableKind: 0, wealth: 0, securityLevel: 0 };
// Rooms as LocationType numbers: DOCKING_CONCOURSE 1, MARKETPLACE 3, MESS_BAR 4, OFFICIAL_BUILDING 9; and
// DOCKING_CONCOURSE 1, WORKSHOP_SHIPYARD 2, MESS_BAR 4.
const BETA_ROOMS = [1, 3, 4, 9];
const INDEPENDENT_ROOMS = [1, 2, 4];
const VECTOR_HEX = COMMON_HEX + '04000000' + '62657461' + '03000000' + '0100000003000000' + '0300000003000000' + '0900000005000000' + '0c000000' + '00000000' +
  '01000000' + '03000000' + '02000000' + '01000000' +
  '04000000' + '01000000' + '03000000' + '04000000' + '09000000';
const VECTOR_SIGNATURE =
  '7LiuCKP8rqMlsfhahygOrEGipUk6mbclP5s1coXgKOktHE6l317Wn1rCgmdKSl+LFsKbgANvv6NAVwKAYSeuDA==';
const INDEPENDENT_VECTOR_HEX = COMMON_HEX + '00000000' + '02000000' + '0100000003000000' + '0900000004000000' + '0c000000' + '03000000' +
  '01000000' + '03000000' + '01000000' + '03000000' +
  '03000000' + '01000000' + '02000000' + '04000000';
const INDEPENDENT_SIGNATURE =
  'L2b8OFARKN/F7OrqySJ/zLCiPLG9QAhYTMiJW8Dvq/GtF02gCLNWn+s7sPTEq+Ry8ZiwcltWKlOum556GzBiAw==';
const EMPTY_VECTOR_HEX = COMMON_HEX + '04000000' + '62657461' + '00000000'.repeat(8);
const EMPTY_SIGNATURE =
  'fe5IZ/qo6h4H299Uk9Q/hsPy3VPNsCEual+K8AZ8ICRtCrGDZcOVru952mumSraGmQoWcBzQ/sPeNKQXhqJ0Bg==';
const vectorReceipt = (overrides = {}) => ({
  pilotId: 'pilot-1',
  dockedEntityId: '07070707-0707-4707-8707-070707070707',
  systemH3: '8828308281fffff',
  dockedAtMs: 1791811000000,
  issuedAtMs: 1791811012345,
  nonce: Buffer.alloc(16, 0xab).toString('base64'),
  controllingFactionId: 'beta',
  outfittingStock: BETA_STOCK,
  stockedQualityMask: 0b1100,
  artisanMaxTier: 0,
  ...BETA_PROFILE,
  stationRooms: BETA_ROOMS,
  signature: VECTOR_SIGNATURE,
  ...overrides
});
const vectorKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
  format: 'der',
  type: 'pkcs8'
});

describe('docked receipt verifier', () => {
  test('canonical payload and signature match the eotha-contracts vectors', () => {
    const publicKey = createPublicKey(vectorKey);
    const cases = [
      [vectorReceipt(), VECTOR_HEX, VECTOR_SIGNATURE, 181],
      [
        vectorReceipt({
          controllingFactionId: '',
          outfittingStock: INDEPENDENT_STOCK,
          artisanMaxTier: 3,
          ...INDEPENDENT_PROFILE,
          stationRooms: INDEPENDENT_ROOMS,
          signature: INDEPENDENT_SIGNATURE
        }),
        INDEPENDENT_VECTOR_HEX, INDEPENDENT_SIGNATURE, 165
      ],
      [
        vectorReceipt({ outfittingStock: [], stockedQualityMask: 0, ...NO_PROFILE, stationRooms: [], signature: EMPTY_SIGNATURE }),
        EMPTY_VECTOR_HEX, EMPTY_SIGNATURE, 141
      ]
    ];
    for (const [receipt, hex, signature, length] of cases) {
      const payload = canonicalDockedReceiptPayload(receipt);
      assert.equal(payload.length, length);
      assert.equal(payload.toString('hex'), hex);
      assert.equal(sign(null, payload, vectorKey).toString('base64'), signature);
      assert.equal(verifyDockedReceipt(receipt, publicKey), true);
    }
  });

  test('the catalog is signed: changing or dropping any part of it breaks the signature', () => {
    const publicKey = createPublicKey(vectorKey);
    const changes = {
      outfittingStock: [{ componentType: 1, maxTier: 4 }, ...BETA_STOCK.slice(1)],
      stockedQualityMask: 0b1110,
      artisanMaxTier: 3
    };
    for (const [field, value] of Object.entries(changes)) {
      assert.equal(verifyDockedReceipt(vectorReceipt({ [field]: value }), publicKey), false, field);
    }
    assert.equal(verifyDockedReceipt(vectorReceipt({ outfittingStock: BETA_STOCK.slice(0, 2) }), publicKey), false, 'entry dropped');
    assert.equal(verifyDockedReceipt(vectorReceipt({ outfittingStock: [...BETA_STOCK, { componentType: 10, maxTier: 1 }] }), publicKey), false, 'entry added');
    for (const field of ['outfittingStock', 'stockedQualityMask', 'artisanMaxTier']) {
      assert.equal(verifyDockedReceipt(vectorReceipt({ [field]: undefined }), publicKey), false, `${field} missing`);
    }
  });

  test('the dock profile is signed: changing any of the four, or dropping it to unknown, breaks the signature', () => {
    const publicKey = createPublicKey(vectorKey);
    const changes = {
      dockClass: 4, // PLANET_OUTPOST
      dockableKind: 2, // MINING
      wealth: 1, // THRIVING
      securityLevel: 2 // LOW
    };
    for (const [field, value] of Object.entries(changes)) {
      assert.equal(verifyDockedReceipt(vectorReceipt({ [field]: value }), publicKey), false, field);
      assert.equal(verifyDockedReceipt(vectorReceipt({ [field]: undefined }), publicKey), false, `${field} missing`);
    }
    assert.equal(verifyDockedReceipt(vectorReceipt(NO_PROFILE), publicKey), false, 'no profile');
  });

  test('the room list is signed: changing, adding, dropping or emptying a room breaks the signature', () => {
    const publicKey = createPublicKey(vectorKey);
    const lists = {
      'room changed': [1, 3, 4, 8],
      'room added': [1, 3, 4, 6, 9],
      'room dropped': [1, 3, 9],
      'no rooms': []
    };
    for (const [what, stationRooms] of Object.entries(lists)) {
      assert.equal(verifyDockedReceipt(vectorReceipt({ stationRooms }), publicKey), false, what);
    }
    assert.equal(verifyDockedReceipt(vectorReceipt({ stationRooms: undefined }), publicKey), false, 'stationRooms missing');
  });

  test('a room list not in the one canonical form is rejected, even under a valid signature', () => {
    const lists = {
      'out of order': [3, 1, 4],
      duplicate: [1, 3, 3],
      'UNSPECIFIED room': [0, 1, 3]
    };
    for (const [name, stationRooms] of Object.entries(lists)) {
      assert.equal(verifyDockedReceipt(dockedReceipt('pilot-1', { stationRooms }), app.claimKey.key), false, name);
    }
    for (const stationRooms of [[1, -2], [1, 2 ** 32], [1, 2.5], ['1'], 'MESS_BAR']) {
      assert.throws(() => canonicalDockedReceiptPayload(vectorReceipt({ stationRooms })), /station rooms/);
      assert.equal(verifyDockedReceipt(vectorReceipt({ stationRooms }), createPublicKey(vectorKey)), false);
    }
  });

  test('a room number the service does not know still verifies: it is signed as received', () => {
    assert.equal(verifyDockedReceipt(dockedReceipt('pilot-1', { stationRooms: [1, 4, 42] }), app.claimKey.key), true);
    assert.equal(verifyDockedReceipt(dockedReceipt('pilot-1', { stationRooms: [] }), app.claimKey.key), true);
  });

  test('a dock profile value that is not a u32 is rejected, never signed', () => {
    for (const overrides of [{ dockableKind: -1 }, { wealth: 1.5 }, { securityLevel: 2 ** 32 }, { dockClass: '1' }]) {
      assert.throws(() => canonicalDockedReceiptPayload(vectorReceipt(overrides)), /dock profile/);
      assert.equal(verifyDockedReceipt(vectorReceipt(overrides), createPublicKey(vectorKey)), false);
    }
  });

  test('a profile number the service does not know still verifies: it is signed as received', () => {
    const receipt = dockedReceipt('pilot-1', { dockableKind: 99, wealth: 99, securityLevel: 99, dockClass: 99 });
    assert.equal(verifyDockedReceipt(receipt, app.claimKey.key), true);
  });

  test('a catalog not in the one canonical form is rejected, even under a valid signature', () => {
    const [hull, cargo] = BETA_STOCK;
    const catalogs = {
      'out of order': { outfittingStock: [cargo, hull] },
      'duplicate type': { outfittingStock: [hull, { ...hull, maxTier: 2 }] },
      'UNSPECIFIED type': { outfittingStock: [{ componentType: 0, maxTier: 1 }, hull] },
      'tier 0': { outfittingStock: [{ componentType: 1, maxTier: 0 }] },
      'UNSPECIFIED quality bit': { stockedQualityMask: 0b1101 }
    };
    for (const [name, overrides] of Object.entries(catalogs)) {
      assert.equal(verifyDockedReceipt(dockedReceipt('pilot-1', overrides), app.claimKey.key), false, name);
    }
    for (const overrides of [{ stockedQualityMask: 2 ** 32 }, { artisanMaxTier: -1 }, { outfittingStock: [{ componentType: 1, maxTier: 1.5 }] }]) {
      assert.throws(() => canonicalDockedReceiptPayload(vectorReceipt(overrides)), /catalog/);
      assert.equal(verifyDockedReceipt(vectorReceipt(overrides), createPublicKey(vectorKey)), false);
    }
  });

  test('the governing faction is signed: swapping it, or dropping it to independent, breaks the signature', () => {
    const publicKey = createPublicKey(vectorKey);
    for (const controllingFactionId of ['', 'alpha', 'gamma']) {
      assert.equal(verifyDockedReceipt(vectorReceipt({ controllingFactionId }), publicKey), false, controllingFactionId);
    }
    assert.equal(verifyDockedReceipt(vectorReceipt({ controllingFactionId: undefined }), publicKey), false);
  });

  test('a faction id the engine never signs is rejected, even under a valid signature', () => {
    for (const controllingFactionId of ['independent', 'delta', 'BETA']) {
      const receipt = dockedReceipt('pilot-1', { controllingFactionId });
      assert.equal(verifyDockedReceipt(receipt, app.claimKey.key), false, controllingFactionId);
    }
  });

  test('a V1 to V4 receipt (older domain, no rooms, profile or catalog) is rejected, never read as a known dock', () => {
    const v5 = dockedReceipt('pilot-1');
    const v5Payload = canonicalDockedReceiptPayload(v5);
    const faction = v5.controllingFactionId.length;
    const v4Body = v5Payload.subarray(23, v5Payload.length - (4 + 4 * v5.stationRooms.length));
    const v3Body = v4Body.subarray(0, v4Body.length - 16);
    const v2Body = v3Body.subarray(0, v3Body.length - (4 + 8 * v5.outfittingStock.length + 8));
    const v1Body = v2Body.subarray(0, v2Body.length - 4 - faction);
    for (const [domain, body] of [['V4', v4Body], ['V3', v3Body], ['V2', v2Body], ['V1', v1Body]]) {
      const payload = Buffer.concat([Buffer.from(`EOTHA_DOCKED_RECEIPT_${domain}`, 'ascii'), body]);
      const older = { ...v5, signature: sign(null, payload, rtseKey).toString('base64') };
      assert.equal(verifyDockedReceipt(older, app.claimKey.key), false, domain);
      assert.equal(verifyDockedReceipt({ ...older, stationRooms: [] }, app.claimKey.key), false, `${domain} as no rooms`);
      assert.equal(verifyDockedReceipt({ ...older, outfittingStock: [], stockedQualityMask: 0, artisanMaxTier: 0 }, app.claimKey.key), false, `${domain} as empty catalog`);
    }
    // The V4 layout signed under the V5 domain (no room count at all) is not a V5 receipt either.
    const noRoomCount = Buffer.concat([Buffer.from('EOTHA_DOCKED_RECEIPT_V5', 'ascii'), v4Body]);
    const truncated = { ...v5, stationRooms: [], signature: sign(null, noRoomCount, rtseKey).toString('base64') };
    assert.equal(verifyDockedReceipt(truncated, app.claimKey.key), false, 'V5 domain without the room list');
  });

  test('flipping any signed field breaks verification', () => {
    const publicKey = createPublicKey(vectorKey);
    const changes = {
      pilotId: 'pilot-2',
      dockedEntityId: '07070707-0707-4707-8707-070707070708',
      systemH3: '8828308281ffffe',
      dockedAtMs: 1791811000001,
      issuedAtMs: 1791811012344,
      nonce: Buffer.alloc(16, 0xac).toString('base64')
    };
    for (const [field, value] of Object.entries(changes)) {
      assert.equal(verifyDockedReceipt({ ...vectorReceipt(), [field]: value }, publicKey), false, field);
    }
  });

  test('never throws on malformed input', () => {
    const publicKey = createPublicKey(vectorKey);
    const good = vectorReceipt();
    for (const bad of [
      undefined, null, {}, { ...good, signature: undefined }, { ...good, signature: 'AAAA' },
      { ...good, dockedEntityId: 'not-a-uuid' }, { ...good, nonce: 'AAAA' }, { ...good, pilotId: undefined },
      { ...good, issuedAtMs: -1 }, { ...good, issuedAtMs: 'soon' }
    ]) {
      assert.equal(verifyDockedReceipt(bad, publicKey), false);
    }
    assert.equal(verifyDockedReceipt(good, null), false);
  });

  test('a receipt signed by the login key never verifies against the claim key', () => {
    const receipt = dockedReceipt('pilot-1', {}, loginKey);
    assert.equal(verifyDockedReceipt(receipt, app.claimKey.key), false);
    assert.equal(verifyDockedReceipt(receipt, createPublicKey(loginKey)), true);
  });

  test('the test helper signs exactly what the verifier checks', () => {
    assert.equal(verifyDockedReceipt(dockedReceipt('pilot-1'), app.claimKey.key), true);
  });

  test('freshness: the full TTL of age and 5 s of skew are inclusive, one more millisecond is not', () => {
    assert.equal(DOCKED_RECEIPT_TTL_MS, 300_000);
    assert.equal(DOCKED_RECEIPT_MAX_SKEW_MS, 5_000);
    const now = 1_800_000_000_000;
    const at = (issuedAtMs, dockedAtMs = issuedAtMs - 1_000) => isDockedReceiptFresh({ issuedAtMs, dockedAtMs }, now);
    assert.equal(at(now), true);
    assert.equal(at(now - DOCKED_RECEIPT_TTL_MS), true);
    assert.equal(at(now - DOCKED_RECEIPT_TTL_MS - 1), false);
    assert.equal(at(now + 5_000), true);
    assert.equal(at(now + 5_001), false);
    assert.equal(at(now, now), true);
    assert.equal(at(now, now + 1), false);
  });
});

describe('POST /ship/upgrade requires a docked receipt', () => {
  before(async () => { await app.ready(); });
  after(async () => { await closeApp(); });

  const COST = upgradeCost(1, 2);
  const funded = async (prefix) => {
    const pilot = await newPilot(prefix);
    await setCredits(pilot, 10_000);
    return pilot;
  };
  const upgrade = (pilot, dockedReceiptBody, body = { componentType: 'HULL', targetTier: 2 }) =>
    call(pilot, 'POST', '/ship/upgrade', dockedReceiptBody === undefined ? body : { ...body, dockedReceipt: dockedReceiptBody });
  const hullTier = async (pilot) =>
    json(await call(pilot, 'GET', '/ship/loadout')).components.find((c) => c.type === 'HULL').tier;

  // A refusal must leave the pilot exactly as it was.
  async function assertRefused(pilot, res, code) {
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(json(res).code, code);
    assert.equal(await credits(pilot), 10_000);
    assert.equal(await hullTier(pilot), 1);
  }

  test('a fresh receipt for this pilot lets the upgrade through', async () => {
    const pilot = await funded('Docked');
    const res = await upgrade(pilot, dockedReceipt(pilot));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).credits, 10_000 - COST);
    assert.equal(await hullTier(pilot), 2);
  });

  test('a missing receipt is refused with docked_receipt_required', async () => {
    const pilot = await funded('NoReceipt');
    await assertRefused(pilot, await upgrade(pilot, undefined), 'docked_receipt_required');
  });

  test('the docked check runs before the request is otherwise judged', async () => {
    const pilot = await funded('Undocked');
    const res = await upgrade(pilot, undefined, { componentType: 'LIFE_SUPPORT', targetTier: 0 });
    assert.equal(res.statusCode, 403);
    assert.equal(json(res).code, 'docked_receipt_required');
  });

  test('a receipt for another pilot is refused with docked_receipt_invalid, even if genuinely signed', async () => {
    const pilot = await funded('Thief');
    const other = await newPilot('Victim');
    await assertRefused(pilot, await upgrade(pilot, dockedReceipt(other)), 'docked_receipt_invalid');
  });

  test('a tampered receipt is refused with docked_receipt_invalid', async () => {
    const pilot = await funded('Tamper');
    for (const change of [
      { systemH3: '8828308283fffff' },
      { dockedEntityId: '07070707-0707-4707-8707-070707070707' },
      { nonce: Buffer.alloc(16, 1).toString('base64') },
      { dockedAtMs: Date.now() - 5_000 }
    ]) {
      const receipt = { ...dockedReceipt(pilot), ...change };
      await assertRefused(pilot, await upgrade(pilot, receipt), 'docked_receipt_invalid');
    }
    // Pushing the issue time forward to dodge expiry also breaks the signature.
    const stale = dockedReceipt(pilot, { issuedAtMs: Date.now() - DOCKED_RECEIPT_TTL_MS - 120_000, dockedAtMs: Date.now() - DOCKED_RECEIPT_TTL_MS - 130_000 });
    await assertRefused(pilot, await upgrade(pilot, { ...stale, issuedAtMs: Date.now() }), 'docked_receipt_invalid');
  });

  test('a signature that is not valid is refused with docked_receipt_invalid', async () => {
    const pilot = await funded('BadSig');
    const zeros = Buffer.alloc(64).toString('base64');
    await assertRefused(pilot, await upgrade(pilot, dockedReceipt(pilot, { signature: zeros })), 'docked_receipt_invalid');
  });

  test('a receipt signed by the login key is refused with docked_receipt_invalid', async () => {
    const pilot = await funded('LoginKey');
    await assertRefused(pilot, await upgrade(pilot, dockedReceipt(pilot, {}, loginKey)), 'docked_receipt_invalid');
  });

  test('an expired receipt is refused with docked_receipt_expired, and a fresh one then works', async () => {
    const pilot = await funded('Expired');
    const issuedAtMs = Date.now() - DOCKED_RECEIPT_TTL_MS - 1_000;
    const old = dockedReceipt(pilot, { issuedAtMs, dockedAtMs: issuedAtMs - 5_000 });
    await assertRefused(pilot, await upgrade(pilot, old), 'docked_receipt_expired');
    assert.equal((await upgrade(pilot, dockedReceipt(pilot))).statusCode, 200);
  });

  test('a receipt issued too far in the future is refused with docked_receipt_expired', async () => {
    const pilot = await funded('Future');
    const issuedAtMs = Date.now() + DOCKED_RECEIPT_MAX_SKEW_MS + 1_000;
    const early = dockedReceipt(pilot, { issuedAtMs, dockedAtMs: issuedAtMs - 5_000 });
    await assertRefused(pilot, await upgrade(pilot, early), 'docked_receipt_expired');
  });

  test('a little clock skew is tolerated', async () => {
    const pilot = await funded('Skewed');
    const issuedAtMs = Date.now() + 2_000;
    const res = await upgrade(pilot, dockedReceipt(pilot, { issuedAtMs, dockedAtMs: issuedAtMs - 5_000 }));
    assert.equal(res.statusCode, 200, res.body);
  });

  test('a receipt claiming a docking after its own issue time is refused with docked_receipt_expired', async () => {
    const pilot = await funded('TimeTravel');
    const now = Date.now();
    const odd = dockedReceipt(pilot, { issuedAtMs: now - 1_000, dockedAtMs: now });
    await assertRefused(pilot, await upgrade(pilot, odd), 'docked_receipt_expired');
  });

  test('a receipt is not single-use: it serves several upgrades inside its window', async () => {
    const pilot = await funded('Reuse');
    const receipt = dockedReceipt(pilot);
    assert.equal((await upgrade(pilot, receipt, { componentType: 'HULL', targetTier: 2 })).statusCode, 200);
    assert.equal((await upgrade(pilot, receipt, { componentType: 'RADAR', targetTier: 2 })).statusCode, 200);
  });

  test('a malformed receipt is a schema error, not a charge', async () => {
    const pilot = await funded('Malformed');
    const good = dockedReceipt(pilot);
    for (const bad of [
      { ...good, dockedEntityId: good.dockedEntityId.toUpperCase() },
      { ...good, dockedEntityId: good.dockedEntityId.replaceAll('-', '') },
      { ...good, nonce: Buffer.alloc(8).toString('base64') },
      { ...good, signature: 'c2ln' },
      { ...good, systemH3: 'xyz' },
      { ...good, issuedAtMs: -1 },
      { ...good, signature: undefined },
      { ...good, stationRooms: undefined },
      { ...good, stationRooms: [0, 1] },
      { ...good, stationRooms: ['MESS_BAR'] },
      { ...good, stationRooms: Array.from({ length: 65 }, (_, i) => i + 1) },
      'docked'
    ]) {
      assert.equal((await upgrade(pilot, bad)).statusCode, 400);
    }
    assert.equal(await credits(pilot), 10_000);
  });

  test('without a claim key the route refuses with 503 CLAIM_KEY_NOT_CONFIGURED and charges nothing', async () => {
    const pilot = await funded('Keyless');
    const receipt = dockedReceipt(pilot);
    const configured = app.claimKey;
    app.claimKey = null;
    try {
      const res = await upgrade(pilot, receipt);
      assert.equal(res.statusCode, 503);
      assert.equal(json(res).error, 'CLAIM_KEY_NOT_CONFIGURED');
    } finally {
      app.claimKey = configured;
    }
    assert.equal(await credits(pilot), 10_000);
    assert.equal((await upgrade(pilot, receipt)).statusCode, 200);
  });

  test('GET /ship/loadout needs no receipt', async () => {
    const pilot = await newPilot('Reader');
    assert.equal((await call(pilot, 'GET', '/ship/loadout')).statusCode, 200);
  });
});
