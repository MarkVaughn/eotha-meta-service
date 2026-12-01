import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { PASSWORD, VOUCHER_KEY_ID, addCrew, app, attestationHeaders, call, closeApp, json, newPilot, rtseKey, voucherPublicKey } from './helpers.js';
import { MIN, SITE_2, SITE_3, anchorClaim, anchorTeam, crewManifest, crewRow, nonceHexOf, records, refusals, settle, signedClaim } from './expedition-helpers.js';
import { CREW_MANIFEST_CLOCK_SKEW_MS, CREW_MANIFEST_LIFETIME_MS } from '../src/config/expedition.js';
import { MAX_REWARD_CREDITS } from '../src/config/missions.js';
import {
  AWAY_CREW_MANIFEST_DOMAIN,
  buildCrewManifest,
  canonicalCrewManifestPayload,
  crewFitToLand,
  crewManifestProblem,
  signCrewManifest
} from '../src/lib/crew-manifest.js';

before(async () => { await app.ready(); });
after(closeApp);

// The fixed vectors from eotha-contracts `scripts/check-away-crew-manifest-vector.js` (and tests/contracts_test.rs):
// the meta-service test key, Ed25519 seed [9; 32]. The expected bytes are spelled out here, so the signer is checked
// against the contracts hex and not against its own encoder.
const VECTOR_HEX =
  '454f5448415f415741595f435245575f4d414e49464553545f5631' + // domain, 27 bytes
  '1a000000' + '6d6574612d637265772d6d616e69666573742d323032362d3131' + // lp(issuer_key_id) "meta-crew-manifest-2026-11"
  '07000000' + '70696c6f742d31' + // lp(pilot_id)
  '06000000' + '736869702d31' + // lp(ship_id) "ship-1"
  '02000000' + // crew count
  '08000000' + '637265772d736369' + // lp(crew_id) "crew-sci"
  '07000000' + '534349454e4345' + // lp(class_id) "SCIENCE"
  '05000000' + '4144455054' + // lp(rank_id) "ADEPT"
  '03000000' + '513034' + // lp(quirk_id) "Q04"
  '5a000000' + '800c0000' + '3a000000' + // morale 90, seniority_xp 3200, luck 58
  '08000000' + '637265772d656e67' + // lp(crew_id) "crew-eng"
  '08000000' + '454e47494e454552' + // lp(class_id) "ENGINEER"
  '06000000' + '4d4153544552' + // lp(rank_id) "MASTER"
  '03000000' + '513130' + // lp(quirk_id) "Q10"
  '2a000000' + '4c1d0000' + '2e000000' + // morale 42, seniority_xp 7500, luck 46
  '06000000' + // captain_level 6
  '00244530a1010000' + // issued_at_ms 1791811200000
  'e0b74930a1010000' + // expires_at_ms 1791811500000 (issued + 5 min)
  'abababababababababababababababab' + // nonce
  '10000000' + 'efefefefefefefefefefefefefefefef'; // last_claim_nonce
const VECTOR_SIGNATURE = 'z741JPNShBzAOSzwU0/DQBFTRamX8TlCPTv2J1q7I+Ljb8mMcN8KJTtjgj2I0ygcHfz9ejFnjgPFG7j6YEYcCA==';
// The smallest manifest: one member with no quirk, morale 0 and an unset luck, no captain level and no last result.
const EMPTY_VECTOR_HEX =
  '454f5448415f415741595f435245575f4d414e49464553545f5631' +
  '1a000000' + '6d6574612d637265772d6d616e69666573742d323032362d3131' +
  '07000000' + '70696c6f742d31' +
  '06000000' + '736869702d31' +
  '01000000' + // crew count
  '08000000' + '637265772d646f63' + // lp(crew_id) "crew-doc"
  '06000000' + '444f43544f52' + // lp(class_id) "DOCTOR"
  '06000000' + '4e4f56494345' + // lp(rank_id) "NOVICE"
  '00000000' + // lp(quirk_id) empty: a zero length prefix
  '00000000' + '00000000' + '00000000' + // morale 0, seniority_xp 0, luck 0 (unset, read as 50)
  '00000000' + // captain_level 0 (not stated)
  '00244530a1010000' +
  'e0b74930a1010000' +
  'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' +
  '00000000'; // last_claim_nonce empty: a zero length prefix
const EMPTY_SIGNATURE = 'ycb0fQlTSDN8PSmvovz64KQhWQmICnazulrke+lXXBSDTFdj+fW7H3y+uYpuGx3Wp22Hd6aYPTEgfrjKMC/tDQ==';

const seedKey = (byte) => createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, byte)]),
  format: 'der',
  type: 'pkcs8'
});
const metaVectorKey = seedKey(9);
const rtseVectorKey = seedKey(7);
const KEY_ID = 'meta-crew-manifest-2026-11';

const vectorManifest = (overrides = {}) => ({
  issuerKeyId: KEY_ID,
  pilotId: 'pilot-1',
  shipId: 'ship-1',
  crew: [
    { crewId: 'crew-sci', classId: 'SCIENCE', rankId: 'ADEPT', quirkId: 'Q04', morale: 90, seniorityXp: 3200, luck: 58 },
    { crewId: 'crew-eng', classId: 'ENGINEER', rankId: 'MASTER', quirkId: 'Q10', morale: 42, seniorityXp: 7500, luck: 46 }
  ],
  captainLevel: 6,
  issuedAtMs: 1791811200000,
  expiresAtMs: 1791811500000,
  nonce: Buffer.alloc(16, 0xab),
  lastClaimNonce: Buffer.alloc(16, 0xef),
  ...overrides
});
const emptyManifest = (overrides = {}) => vectorManifest({
  crew: [{ crewId: 'crew-doc', classId: 'DOCTOR', rankId: 'NOVICE', quirkId: '', morale: 0, seniorityXp: 0, luck: 0 }],
  captainLevel: 0,
  nonce: Buffer.alloc(16, 0xcd),
  lastClaimNonce: Buffer.alloc(0),
  ...overrides
});

// The signed bytes of a manifest in its wire form, assembled here rather than with src/lib/crew-manifest.js, so the
// route's signature is checked against an independent encoder.
function wireSigningBytes(manifest) {
  const u32 = (value) => {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(value);
    return buf;
  };
  const u64 = (value) => {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(BigInt(value));
    return buf;
  };
  const str = (value) => {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([u32(bytes.length), bytes]);
  };
  const lastClaimNonce = Buffer.from(manifest.last_claim_nonce, 'base64');
  return Buffer.concat([
    Buffer.from('EOTHA_AWAY_CREW_MANIFEST_V1', 'ascii'),
    str(manifest.issuer_key_id),
    str(manifest.pilot_id),
    str(manifest.ship_id),
    u32(manifest.crew.length),
    ...manifest.crew.flatMap((member) => [
      str(member.crew_id), str(member.class_id), str(member.rank_id), str(member.quirk_id),
      u32(member.morale), u32(member.seniority_xp), u32(member.luck)
    ]),
    u32(manifest.captain_level),
    u64(manifest.issued_at_ms),
    u64(manifest.expires_at_ms),
    Buffer.from(manifest.nonce, 'base64'),
    u32(lastClaimNonce.length),
    lastClaimNonce
  ]);
}
const verifies = (manifest, publicKey = voucherPublicKey) =>
  verify(null, wireSigningBytes(manifest), publicKey, Buffer.from(manifest.signature, 'base64'));

const shipIdOf = async (pilot) => json(await call(pilot, 'GET', '/ship/loadout')).ship_id;
const manifestOf = async (pilot) => {
  const res = await crewManifest(pilot);
  assert.equal(res.statusCode, 200, res.body);
  return json(res).manifest;
};
// A claim whose expedition ended `agoMs` ago: far enough back that a manifest may follow it at once.
const endedAgo = (agoMs) => ({ completedAtMs: Date.now() - agoMs });

describe('away crew manifest signing', () => {
  test('canonical payload and signature match the eotha-contracts vectors', () => {
    const payload = canonicalCrewManifestPayload(vectorManifest());
    assert.equal(AWAY_CREW_MANIFEST_DOMAIN.length, 27);
    assert.equal(payload.length, 242);
    assert.equal(payload.toString('hex'), VECTOR_HEX);
    assert.equal(sign(null, payload, metaVectorKey).toString('base64'), VECTOR_SIGNATURE);

    const wire = signCrewManifest({ keyId: KEY_ID, privateKey: metaVectorKey }, vectorManifest());
    assert.equal(wire.signature, VECTOR_SIGNATURE);
    assert.equal(wireSigningBytes(wire).toString('hex'), VECTOR_HEX);
    assert.equal(verifies(wire, createPublicKey(metaVectorKey)), true);
    // The engine's own claim key never verifies a manifest: this service signs it, not the engine.
    assert.equal(verifies(wire, createPublicKey(rtseVectorKey)), false);
    assert.deepEqual(wire.crew[0], {
      crew_id: 'crew-sci', class_id: 'SCIENCE', rank_id: 'ADEPT', quirk_id: 'Q04', morale: 90, seniority_xp: 3200, luck: 58
    });
    assert.equal(wire.nonce, Buffer.alloc(16, 0xab).toString('base64'));
    assert.equal(wire.last_claim_nonce, Buffer.alloc(16, 0xef).toString('base64'));
  });

  test('the smallest manifest signs empty values as zero length prefixes and zeros', () => {
    const payload = canonicalCrewManifestPayload(emptyManifest());
    assert.equal(payload.length, 170);
    assert.equal(payload.toString('hex'), EMPTY_VECTOR_HEX);
    const wire = signCrewManifest({ keyId: KEY_ID, privateKey: metaVectorKey }, emptyManifest());
    assert.equal(wire.signature, EMPTY_SIGNATURE);
    assert.equal(wire.last_claim_nonce, '');
    assert.equal(wire.crew[0].quirk_id, '');
  });

  test('refuses to sign a manifest the engine would reject as malformed, or under another key id', () => {
    const [sci, eng] = vectorManifest().crew;
    const malformed = [
      [{ nonce: Buffer.alloc(15) }, /nonce/],
      [{ lastClaimNonce: Buffer.alloc(8) }, /lastClaimNonce/],
      [{ expiresAtMs: 1791811200000 - 1 }, /expiresAtMs/],
      [{ expiresAtMs: 1791811200000 + CREW_MANIFEST_LIFETIME_MS + 1 }, /expiresAtMs/],
      [{ captainLevel: 11 }, /captainLevel/],
      [{ crew: [{ ...sci, crewId: '' }] }, /crewId/],
      [{ crew: [sci, { ...eng, crewId: sci.crewId }] }, /twice/],
      [{ crew: [{ ...sci, rankId: 'LEGEND' }] }, /rankId/],
      [{ crew: [{ ...sci, morale: 101 }] }, /morale/],
      [{ crew: [{ ...sci, luck: 101 }] }, /luck/],
      [{ crew: [{ ...sci, seniorityXp: -1 }] }, /seniorityXp/]
    ];
    for (const [change, message] of malformed) {
      assert.match(crewManifestProblem(vectorManifest(change)), message);
      assert.throws(() => canonicalCrewManifestPayload(vectorManifest(change)), /Malformed crew manifest/);
    }
    assert.equal(crewManifestProblem(vectorManifest()), null);
    assert.equal(crewManifestProblem(vectorManifest({ expiresAtMs: 1791811200000 + CREW_MANIFEST_LIFETIME_MS })), null);
    assert.equal(CREW_MANIFEST_LIFETIME_MS, 5 * MIN);
    assert.throws(() => signCrewManifest({ keyId: 'another-key', privateKey: metaVectorKey }, vectorManifest()), /another key/);
  });

  test('the crew fit to land are those neither traumatized nor detained, and a built manifest lives five minutes', () => {
    const nowMs = 1791811200000;
    const member = (id, overrides = {}) => ({
      id, crewClass: 'SCIENCE', rank: 'NOVICE', quirkId: 'Q13', morale: 75, seniorityXp: 12, luck: 47, ...overrides
    });
    const crew = [
      member('fit'),
      member('hurt', { traumaUntil: new Date(nowMs + 1), traumaType: 'CONCUSSION' }),
      member('healed', { traumaUntil: new Date(nowMs), traumaType: 'CONCUSSION' }),
      member('held', { detained: true }),
      member('resigned', { morale: 0 }),
      member('flying', { morale: 80, colorsMoraleShift: 10 })
    ];
    assert.deepEqual(crewFitToLand(crew, nowMs).map((m) => m.id), ['fit', 'healed', 'resigned', 'flying']);

    const manifest = buildCrewManifest({
      issuerKeyId: KEY_ID, pilotId: 'pilot-1', ship: { id: 'ship-1', crew, captain: { level: 4 } }, lastClaimNonce: Buffer.alloc(0), nowMs
    });
    assert.equal(crewManifestProblem(manifest), null);
    assert.equal(manifest.issuedAtMs, nowMs);
    assert.equal(manifest.expiresAtMs, nowMs + 5 * MIN);
    assert.equal(manifest.captainLevel, 4);
    assert.equal(manifest.nonce.length, 16);
    // The base luck is signed as stored: the quirk's points (CHARMING, +3) are the engine's to apply from the quirk id.
    assert.deepEqual(manifest.crew[0], { crewId: 'fit', classId: 'SCIENCE', rankId: 'NOVICE', quirkId: 'Q13', morale: 75, seniorityXp: 12, luck: 47 });
    // Morale is the morale the member acts at: the Flying Colors shift included, a resigned member at 0.
    assert.equal(manifest.crew.find((m) => m.crewId === 'flying').morale, 90);
    assert.equal(manifest.crew.find((m) => m.crewId === 'resigned').morale, 0);
  });
});

describe('POST /game/expeditions/crew-manifest', () => {
  test('signs the crew fit to land, the captain level and the ship with the voucher key', async () => {
    const p = await newPilot('Manifest');
    const science = await addCrew(p, { crewClass: 'SCIENCE', rank: 'ADEPT', quirkId: 'Q04', morale: 90, seniorityXp: 3200, luck: 58 });
    await addCrew(p, { crewClass: 'ENGINEER', traumaUntil: new Date(Date.now() + 10 * MIN), traumaType: 'CONCUSSION' });
    await addCrew(p, { crewClass: 'DOCTOR', detainedUntil: new Date(Date.now() + 10 * MIN) });
    await addCrew(p, { crewClass: 'CHEF', status: 'STANDBY', spaceshipId: null });
    const resigned = await addCrew(p, { crewClass: 'PILOT', rank: 'MASTER', quirkId: 'Q10', morale: 0, luck: 46 });
    const before = Date.now();

    const manifest = await manifestOf(p);
    assert.deepEqual(Object.keys(manifest).sort(), [
      'captain_level', 'crew', 'expires_at_ms', 'issued_at_ms', 'issuer_key_id', 'last_claim_nonce', 'nonce', 'pilot_id', 'ship_id', 'signature'
    ]);
    assert.equal(manifest.issuer_key_id, VOUCHER_KEY_ID);
    assert.equal(manifest.pilot_id, p.id);
    assert.equal(manifest.ship_id, await shipIdOf(p));
    assert.equal(manifest.captain_level, 1);
    assert.ok(manifest.issued_at_ms >= before && manifest.issued_at_ms <= Date.now());
    assert.equal(manifest.expires_at_ms, manifest.issued_at_ms + CREW_MANIFEST_LIFETIME_MS);
    assert.equal(Buffer.from(manifest.nonce, 'base64').length, 16);
    assert.equal(manifest.last_claim_nonce, '');
    assert.deepEqual(manifest.crew, [
      { crew_id: science.id, class_id: 'SCIENCE', rank_id: 'ADEPT', quirk_id: 'Q04', morale: 90, seniority_xp: 3200, luck: 58 },
      { crew_id: resigned.id, class_id: 'PILOT', rank_id: 'MASTER', quirk_id: 'Q10', morale: 0, seniority_xp: 0, luck: 46 }
    ]);

    assert.equal(Buffer.from(manifest.signature, 'base64').length, 64);
    assert.equal(verifies(manifest), true);
    // Neither the engine's claim key nor the login key signs a manifest.
    assert.equal(verifies(manifest, createPublicKey(rtseKey)), false);
    assert.equal(verifies(manifest, generateKeyPairSync('ed25519').publicKey), false);
    assert.equal(verifies({ ...manifest, captain_level: 2 }), false);
    assert.equal(verifies({ ...manifest, crew: manifest.crew.slice(0, 1) }), false);

    // Every call signs a fresh manifest: a new nonce, so one manifest lands one expedition.
    const second = await manifestOf(p);
    assert.notEqual(second.nonce, manifest.nonce);
    assert.equal(verifies(second), true);
  });

  test('a pilot with no crew fit to land still gets a signed, empty manifest', async () => {
    const p = await newPilot('Alone');
    const manifest = await manifestOf(p);
    assert.deepEqual(manifest.crew, []);
    assert.equal(verifies(manifest), true);
  });

  test('carries the morale the crew act at while the pilot flies colors', async () => {
    const p = await newPilot('Colors');
    const loyal = await addCrew(p, { crewClass: 'SCIENCE', morale: 70, loyaltyAlpha: 80 });
    await app.prisma.player.update({ where: { id: p.id }, data: { activeColorsFactionId: 'alpha' } });
    const manifest = await manifestOf(p);
    assert.equal(manifest.crew.find((m) => m.crew_id === loyal.id).morale, 80);
    assert.equal((await crewRow(loyal)).morale, 70);
  });

  test('states the last expedition result recorded, which an older or unrecorded claim never replaces', async () => {
    const p = await newPilot('LastResult');
    const team = await anchorTeam(p);
    const unhurt = (overrides) => anchorClaim(p, team, { crewStates: [{ crewId: team.science.id, moraleDelta: 1 }], recoveredLots: [], ...overrides });
    const lastNonceHex = async () => Buffer.from((await manifestOf(p)).last_claim_nonce, 'base64').toString('hex');
    assert.equal(await lastNonceHex(), '');

    const first = unhurt(endedAgo(10 * MIN));
    assert.equal((await settle(p, first)).statusCode, 200);
    assert.equal(await lastNonceHex(), nonceHexOf(first));

    // An older claim relayed late settles, but the newer result stays the last one.
    const older = unhurt({ ...endedAgo(30 * MIN), siteNodeH3: SITE_2 });
    assert.equal((await settle(p, older)).statusCode, 200);
    assert.equal((await records(p)).length, 2);
    assert.equal(await lastNonceHex(), nonceHexOf(first));
    // A repeat changes nothing either.
    assert.equal((await settle(p, older)).statusCode, 409);
    assert.equal(await lastNonceHex(), nonceHexOf(first));

    // A forged copy of a newer claim records nothing: its nonce is not the pilot's last result.
    const newer = unhurt({ ...endedAgo(5 * MIN), siteNodeH3: SITE_3 });
    assert.equal((await settle(p, { ...newer, signature: Buffer.alloc(64, 1).toString('base64') })).statusCode, 403);
    assert.equal(await lastNonceHex(), nonceHexOf(first));

    // Nor does a refusal the client can induce: the claim names a member who is no longer aboard.
    await app.prisma.crewMember.update({ where: { id: team.science.id }, data: { status: 'STANDBY', spaceshipId: null } });
    const induced = await settle(p, newer);
    assert.equal(induced.statusCode, 409);
    assert.equal(json(induced).code, 'away_team_crew_not_aboard');
    assert.equal(json(induced).recorded, false);
    assert.equal(await lastNonceHex(), nonceHexOf(first));

    // An authentic claim refused for good counts: it is the newest result, so the manifest states it.
    const unsettleable = unhurt({ ...endedAgo(2 * MIN), rewardCredits: MAX_REWARD_CREDITS + 1 });
    const refused = await settle(p, unsettleable);
    assert.equal(refused.statusCode, 409);
    assert.equal(json(refused).code, 'away_team_claim_unsettleable');
    assert.equal(await lastNonceHex(), nonceHexOf(unsettleable));
    assert.equal((await refusals(p)).length, 1);

    // The held-back claim still settles once the roster is back, and being older it does not become the last result.
    const ship = await app.prisma.spaceship.findFirst({ where: { playerId: p.id, active: true } });
    await app.prisma.crewMember.update({ where: { id: team.science.id }, data: { status: 'ACTIVE', spaceshipId: ship.id } });
    assert.equal((await settle(p, newer)).statusCode, 200);
    assert.equal(await lastNonceHex(), nonceHexOf(unsettleable));
  });

  test('lists the crew as a settlement left them', async () => {
    const p = await newPilot('AfterSettle');
    const team = await anchorTeam(p);
    assert.deepEqual((await manifestOf(p)).crew.map((m) => m.crew_id), [team.science.id, team.engineer.id]);

    assert.equal((await settle(p, anchorClaim(p, team, endedAgo(MIN)))).statusCode, 200);
    const manifest = await manifestOf(p);
    // The engineer was traumatized by the claim and is no longer fit to land; the scientist carries its new state.
    assert.deepEqual(manifest.crew.map((m) => m.crew_id), [team.science.id]);
    assert.equal(manifest.crew[0].morale, 88);
    assert.equal(manifest.crew[0].seniority_xp, 55);
  });

  test('signs none until five seconds after the last expedition ended', async () => {
    const p = await newPilot('TooSoon');
    const team = await anchorTeam(p);
    const claim = anchorClaim(p, team, { completedAtMs: Date.now() });
    assert.equal((await settle(p, claim)).statusCode, 200);
    assert.equal(CREW_MANIFEST_CLOCK_SKEW_MS, 5_000);

    const res = await crewManifest(p);
    assert.equal(res.statusCode, 409, res.body);
    const body = json(res);
    assert.equal(body.code, 'crew_manifest_too_soon');
    assert.equal(body.not_before_ms, claim.completedAtMs + CREW_MANIFEST_CLOCK_SKEW_MS);
    assert.ok(body.retry_after_ms > 0 && body.retry_after_ms <= CREW_MANIFEST_CLOCK_SKEW_MS);
    assert.equal(body.manifest, undefined);

    // Exactly five seconds on, a manifest is signed again, and it is issued no earlier than the engine accepts.
    const [record] = await records(p);
    const endedAt = new Date(Date.now() - CREW_MANIFEST_CLOCK_SKEW_MS);
    await app.prisma.expeditionRecord.update({ where: { id: record.id }, data: { completedAt: endedAt } });
    const manifest = await manifestOf(p);
    assert.ok(manifest.issued_at_ms >= endedAt.getTime() + CREW_MANIFEST_CLOCK_SKEW_MS);
    assert.equal(Buffer.from(manifest.last_claim_nonce, 'base64').toString('hex'), nonceHexOf(claim));
  });

  test('is refused without a session or without the signing key', async () => {
    const p = await newPilot('NoKey');
    assert.equal((await app.inject({ method: 'POST', url: '/game/expeditions/crew-manifest' })).statusCode, 401);
    const key = app.intelVoucherKey;
    app.intelVoucherKey = null;
    try {
      const res = await crewManifest(p);
      assert.equal(res.statusCode, 503);
      assert.equal(json(res).code, 'crew_manifest_key_not_configured');
    } finally {
      app.intelVoucherKey = key;
    }
    assert.equal((await crewManifest(p)).statusCode, 200);
  });
});

describe('the ship a manifest is bound to', () => {
  const login = async (pilot) => {
    const res = await app.inject({
      method: 'POST', url: '/auth/login', headers: attestationHeaders, payload: { email: pilot.email, password: PASSWORD, deviceId: 'login-test-device-id' }
    });
    assert.equal(res.statusCode, 200, res.body);
    return json(res).token;
  };

  test('the session token carries the active ship id once the ship exists, and every reissued token does', async () => {
    const p = await newPilot('ShipClaim');
    // Signed in before the ship row existed: the token names no ship.
    assert.equal(app.jwt.verify(p.token).ship_id, undefined);

    const manifest = await manifestOf(p); // locks the ship, which creates it
    const shipId = await shipIdOf(p);
    assert.equal(manifest.ship_id, shipId);
    assert.equal(app.jwt.verify(await login(p)).ship_id, shipId);

    // A token reissued by a route carries it too, even when the caller's own token did not.
    const member = await addCrew(p, { crewClass: 'SCIENCE' });
    const settled = await settle(p, signedClaim(p, [member], endedAgo(MIN)));
    assert.equal(settled.statusCode, 200, settled.body);
    assert.equal(app.jwt.verify(json(settled).token).ship_id, shipId);
  });
});
