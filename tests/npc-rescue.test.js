import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, randomBytes, randomUUID, sign } from 'node:crypto';
import { addCrew, app, call, closeApp, credits, json, loginKey, newPilot, rtseKey, setCredits } from './helpers.js';
import { canonicalRescuePayload, verifyRescueReward } from '../src/lib/npc-settlement.js';
import { LIQUID_RESOURCE_TYPES, basePriceOf } from '../src/config/cargo.js';
import { MAX_REWARD_CREDITS } from '../src/config/missions.js';
const CAPTAIN_XP = { 1: 40, 2: 60, 3: 80 };
const STANDING_GAIN = 2;


// The fixed vectors of eotha-contracts `scripts/check-npc-rescue-vector.js` (Ed25519 seed [7; 32]): 320 credits from a
// hull 2 "beta" merchant, and 3 units of trade goods from a hull 3 merchant flying no faction's colors.
const HEAD =
  '454f5448415f4e50435f5245534355455f5631' +
  '07000000' + '70696c6f742d31' +
  '66666666666666666666666666666666' +
  '55555555555555555555555555555555' +
  '0f000000' + '383832383330383238316666666666';
const TAIL = 'f9464230a1010000' + 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd';
const CREDITS_VECTOR = HEAD + '04000000' + '62657461' + '02000000' + '4001000000000000' + '00000000' + TAIL;
const CREDITS_SIGNATURE =
  'HNpyMWUNidye4H0eX2EK4JnKQtOYjIM8I8pg5dTszHab7CCXHybbVBBF4YThfi+Ae+R4Wt2HZxSJ/O3cZy2fAQ==';
const GOODS_VECTOR =
  HEAD + '00000000' + '03000000' + '0000000000000000' + '01000000' +
  '0b000000' + '54524144455f474f4f4453' + 'b80b0000' + '01000000' + '10270000' + '00000000' + '00000000' +
  '10000000' + '444f4d45535449435f4f525f46524545' + TAIL;
const GOODS_SIGNATURE =
  'WLD9zlIHDUhzLbzwCacsbFQNt8DthHrmhM7q5h4PUrHCfCC8nWolq/LML0SwuDvno8xnDYQppsbsN3qJNVfTDw==';

const SYSTEM = '8828308281fffff';

const vectorKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
  format: 'der',
  type: 'pkcs8'
});

// A gift of trade goods as the engine loads it: grade 1, full purity, no provenance.
const tradeGoods = (units) => ({
  resourceType: 'TRADE_GOODS', unitsMilli: units * 1000, grade: 1, purityBp: 10000,
  originSystemH3: '', originFactionId: '', customsStatus: 'DOMESTIC_OR_FREE'
});

const vectorCredits = () => ({
  pilotId: 'pilot-1',
  rescueId: '66666666-6666-6666-6666-666666666666',
  merchantEntityId: '55555555-5555-5555-5555-555555555555',
  systemH3: SYSTEM,
  merchantFaction: 'beta',
  merchantHullTier: 2,
  credits: 320,
  giftItems: [],
  issuedAtMs: 1791811012345,
  nonce: Buffer.alloc(16, 0xcd).toString('base64')
});
const vectorGoods = () => ({ ...vectorCredits(), merchantFaction: '', merchantHullTier: 3, credits: 0, giftItems: [tradeGoods(3)] });

// The contract's encoders, written out here rather than imported from src/, so the verifier is checked against an
// independent implementation.
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const str = (s) => Buffer.concat([u32(Buffer.byteLength(s)), Buffer.from(s, 'utf8')]);
const id = (uuid) => Buffer.from(uuid.replaceAll('-', ''), 'hex');
const lotBytes = (lots) => [
  u32(lots.length),
  ...lots.flatMap((lot) => [
    str(lot.resourceType), u32(lot.unitsMilli), u32(lot.grade), u32(lot.purityBp),
    str(lot.originSystemH3 ?? ''), str(lot.originFactionId ?? ''), str(lot.customsStatus ?? '')
  ])
];
const rescueBytes = (r) =>
  Buffer.concat([
    Buffer.from('EOTHA_NPC_RESCUE_V1', 'ascii'),
    str(r.pilotId), id(r.rescueId), id(r.merchantEntityId), str(r.systemH3), str(r.merchantFaction),
    u32(r.merchantHullTier), u64(r.credits), ...lotBytes(r.giftItems), u64(r.issuedAtMs), Buffer.from(r.nonce, 'base64')
  ]);
const manifestBytes = (m) =>
  Buffer.concat([
    Buffer.from('EOTHA_CARGO_MANIFEST_V2', 'ascii'),
    str(m.pilotId), id(m.leaseId), id(m.sessionId), u64(m.seq), ...lotBytes(m.lots), u64(m.issuedAtMs)
  ]);
const saleBytes = (r) =>
  Buffer.concat([
    Buffer.from('EOTHA_SALE_RECORD_V3', 'ascii'),
    str(r.pilotId), str(r.stationId), ...lotBytes(r.items), u64(r.totalCredits), u64(r.soldAtMs),
    Buffer.from(r.nonce, 'base64'), id(r.leaseId), id(r.sessionId), u64(r.seq), ...lotBytes(r.remaining)
  ]);

const signed = (fields, bytes, key = rtseKey) => ({ ...fields, signature: sign(null, bytes(fields), key).toString('base64') });
const freshNonce = () => randomBytes(16).toString('base64');

/** A reward the engine would sign for `pilot` now: by default 320 credits from a hull 2 "beta" merchant. */
const rewardFor = (pilot, overrides = {}, key = rtseKey) =>
  signed({
    pilotId: pilot.id, rescueId: randomUUID(), merchantEntityId: randomUUID(), systemH3: SYSTEM, merchantFaction: 'beta',
    merchantHullTier: 2, credits: 320, giftItems: [], issuedAtMs: Date.now(), nonce: freshNonce(), ...overrides
  }, rescueBytes, key);
/** A gift of `units` trade goods from a hull `units` merchant flying no colors. */
const giftFor = (pilot, units = 3, overrides = {}) =>
  rewardFor(pilot, { merchantFaction: '', merchantHullTier: units, credits: 0, giftItems: [tradeGoods(units)], ...overrides });

const stored = (lot) => ({
  resource_type: lot.resourceType, units_milli: lot.unitsMilli, grade: lot.grade, purity_bp: lot.purityBp,
  ...(lot.originSystemH3 ? { origin_system_h3: lot.originSystemH3 } : {}),
  ...(lot.originFactionId ? { origin_faction_id: lot.originFactionId } : {}),
  ...(lot.customsStatus ? { customs_status: lot.customsStatus } : {})
});

const rescue = (pilot, rescueReward) => call(pilot, 'POST', '/game/npc/rescue', { rescueReward });
const lease = async (pilot) => json(await call(pilot, 'POST', '/game/cargo/lease')).cargo.lease_id;
const hold = async (pilot) => json(await call(pilot, 'GET', '/game/cargo')).lots;
const relay = (pilot, leaseId, sessionId, seq, lots) =>
  call(pilot, 'POST', '/game/cargo/manifest', {
    manifest: signed({ pilotId: pilot.id, leaseId, sessionId, seq, lots, issuedAtMs: Date.now() }, manifestBytes)
  });
const sell = (pilot, saleRecord) => call(pilot, 'POST', '/game/cargo/sell', { saleRecord });
const captainXp = async (pilot) => (await app.prisma.captain.findUnique({ where: { playerId: pilot.id } }))?.xp ?? 0;
const standing = async (pilot, factionId) =>
  (await app.prisma.playerReputation.findUnique({ where: { playerId_factionId: { playerId: pilot.id, factionId } } }))?.standing ?? 0;
const settlements = (pilot) => app.prisma.npcSettlement.count({ where: { playerId: pilot.id } });
const refused = (res, status, code) => {
  assert.equal(res.statusCode, status, res.body);
  assert.equal(json(res).code, code);
};
const ok = (res) => {
  assert.equal(res.statusCode, 200, res.body);
  return json(res);
};

after(closeApp);

describe('NpcRescueReward layout', () => {
  test('payloads and signatures match the eotha-contracts vectors', () => {
    assert.equal(canonicalRescuePayload(vectorCredits()).toString('hex'), CREDITS_VECTOR);
    assert.equal(canonicalRescuePayload(vectorGoods()).toString('hex'), GOODS_VECTOR);
    // The test encoder agrees, so the route tests below sign the same bytes.
    assert.equal(rescueBytes(vectorCredits()).toString('hex'), CREDITS_VECTOR);
    assert.equal(rescueBytes(vectorGoods()).toString('hex'), GOODS_VECTOR);

    assert.equal(sign(null, rescueBytes(vectorCredits()), vectorKey).toString('base64'), CREDITS_SIGNATURE);
    const publicKey = createPublicKey(vectorKey);
    assert.equal(verifyRescueReward({ ...vectorCredits(), signature: CREDITS_SIGNATURE }, publicKey), true);
    assert.equal(verifyRescueReward({ ...vectorGoods(), signature: GOODS_SIGNATURE }, publicKey), true);
  });

  test('changing any signed field breaks verification', () => {
    const publicKey = createPublicKey(vectorKey);
    const reward = { ...vectorCredits(), signature: CREDITS_SIGNATURE };
    for (const change of [
      { pilotId: 'pilot-2' }, { rescueId: reward.merchantEntityId }, { merchantEntityId: reward.rescueId },
      { systemH3: '8828308283fffff' }, { merchantFaction: 'alpha' }, { merchantHullTier: 3 }, { credits: 321 },
      { issuedAtMs: 1791811012346 }, { nonce: freshNonce() }
    ]) {
      assert.equal(verifyRescueReward({ ...reward, ...change }, publicKey), false, JSON.stringify(change));
    }
    const goods = { ...vectorGoods(), signature: GOODS_SIGNATURE };
    assert.equal(verifyRescueReward({ ...goods, giftItems: [tradeGoods(2)] }, publicKey), false);
  });

  test('a correctly signed reward outside the contract rules is invalid, and nothing throws', () => {
    const publicKey = createPublicKey(vectorKey);
    for (const change of [
      { merchantHullTier: 0 }, { merchantHullTier: 4 }, { credits: 0 }, { giftItems: [tradeGoods(1)] }
    ]) {
      const reward = signed({ ...vectorCredits(), ...change }, rescueBytes, vectorKey);
      assert.equal(verifyRescueReward(reward, publicKey), false, JSON.stringify(change));
    }
    for (const bad of [undefined, null, {}, { ...vectorCredits(), signature: 'AAAA' }, { ...vectorCredits(), rescueId: 'x' }]) {
      assert.equal(verifyRescueReward(bad, publicKey), false);
    }
    assert.equal(verifyRescueReward({ ...vectorCredits(), signature: CREDITS_SIGNATURE }, null), false);
  });
});

describe('POST /game/npc/rescue', () => {
  test('pays the credits and awards XP and standing once; a repeat answers the first settlement', async () => {
    const pilot = await newPilot();
    const xpBefore = await captainXp(pilot);
    const betaBefore = await standing(pilot, 'beta');
    const reward = rewardFor(pilot);

    const first = ok(await rescue(pilot, reward));
    assert.deepEqual(
      [first.credits, first.grossCredits, first.crewShareCredits, first.netCredits, first.replayed],
      [320, 320, 0, 320, false]
    );
    assert.deepEqual(first.giftItems, []);
    assert.equal(first.captainXp, CAPTAIN_XP[2]);
    assert.deepEqual(first.reputation, { factionId: 'beta', delta: STANDING_GAIN, standing: betaBefore + STANDING_GAIN });
    assert.equal(typeof first.token, 'string');
    assert.equal(await captainXp(pilot), xpBefore + CAPTAIN_XP[2]);
    assert.equal(await standing(pilot, 'beta'), betaBefore + STANDING_GAIN);

    const again = ok(await rescue(pilot, reward));
    assert.deepEqual(again, {
      credits: 320, grossCredits: 320, crewShareCredits: 0, netCredits: 320, giftItems: [],
      captainXp: CAPTAIN_XP[2], reputation: { factionId: 'beta', delta: STANDING_GAIN }, replayed: true
    });
    assert.equal(await credits(pilot), 320);
    assert.equal(await captainXp(pilot), xpBefore + CAPTAIN_XP[2]);
    assert.equal(await standing(pilot, 'beta'), betaBefore + STANDING_GAIN);
    assert.equal(await settlements(pilot), 1);
  });

  test('one rescue is rewarded once, whatever a second reward for it says', async () => {
    const pilot = await newPilot();
    const reward = rewardFor(pilot);
    ok(await rescue(pilot, reward));
    const second = ok(await rescue(pilot, rewardFor(pilot, { rescueId: reward.rescueId, credits: 550, merchantHullTier: 3 })));
    assert.deepEqual([second.replayed, second.grossCredits, second.captainXp], [true, 320, CAPTAIN_XP[2]]);
    assert.equal(await credits(pilot), 320);
    assert.equal(await settlements(pilot), 1);
  });

  test('a gift of trade goods pays no credits, only XP, and a merchant flying no colors gives no standing', async () => {
    const pilot = await newPilot();
    const xpBefore = await captainXp(pilot);
    const reward = giftFor(pilot, 3);
    const body = ok(await rescue(pilot, reward));
    assert.deepEqual([body.credits, body.grossCredits, body.netCredits, body.crewPayouts], [0, 0, 0, []]);
    assert.deepEqual(body.giftItems, [stored(tradeGoods(3))]);
    assert.equal(body.captainXp, CAPTAIN_XP[3]);
    assert.equal(body.reputation, null);
    assert.equal('token' in body, false);
    assert.equal(await captainXp(pilot), xpBefore + CAPTAIN_XP[3]);
    // The hold is the forced manifest's to write, never the reward's.
    assert.deepEqual(await hold(pilot), []);
  });

  test('each hull tier earns its XP', async () => {
    for (const tier of [1, 2, 3]) {
      const pilot = await newPilot();
      assert.equal(ok(await rescue(pilot, rewardFor(pilot, { merchantHullTier: tier }))).captainXp, CAPTAIN_XP[tier]);
    }
  });

  test('shares the credits with the crew, and the Engineer who helped repair is utilized', async () => {
    const pilot = await newPilot();
    await addCrew(pilot, { crewClass: 'ENGINEER', rank: 'NOVICE', wageShareBp: 500 });
    const reward = rewardFor(pilot, { merchantHullTier: 1, credits: 200 });
    const body = ok(await rescue(pilot, reward));
    assert.deepEqual([body.grossCredits, body.crewShareCredits, body.netCredits], [200, 10, 190]);
    assert.equal(body.crewPayouts.length, 1);
    assert.equal(body.crew_morale.length, 1);
    assert.deepEqual([body.crew_morale[0].crewClass, body.crew_morale[0].utilized], ['ENGINEER', true]);
    assert.equal(typeof body.token, 'string');
    const again = ok(await rescue(pilot, reward));
    assert.deepEqual([again.grossCredits, again.crewShareCredits, again.netCredits, again.replayed], [200, 10, 190, true]);
    assert.equal(await credits(pilot), 190);
  });

  test('a reward past the balance limit changes nothing, and pays once there is room', async () => {
    const pilot = await newPilot();
    await setCredits(pilot, MAX_REWARD_CREDITS - 10);
    const xpBefore = await captainXp(pilot);
    const reward = rewardFor(pilot);
    refused(await rescue(pilot, reward), 409, 'credit_overflow');
    assert.equal(await captainXp(pilot), xpBefore);
    assert.equal(await settlements(pilot), 0);
    await setCredits(pilot, 0);
    assert.equal(ok(await rescue(pilot, reward)).credits, 320);
  });

  test('a nonce settles one thing only', async () => {
    const pilot = await newPilot();
    const reward = rewardFor(pilot);
    ok(await rescue(pilot, reward));
    const other = await newPilot();
    refused(await rescue(other, rewardFor(other, { nonce: reward.nonce })), 409, 'npc_nonce_conflict');
    assert.equal(await credits(other), 0);
    refused(await rescue(pilot, rewardFor(pilot, { nonce: reward.nonce })), 409, 'npc_nonce_conflict');
    assert.equal(await credits(pilot), 320);
    assert.equal(await settlements(pilot), 1);
  });

  test('concurrent relays settle once', async () => {
    const pilot = await newPilot();
    const reward = rewardFor(pilot);
    const results = (await Promise.all([rescue(pilot, reward), rescue(pilot, reward), rescue(pilot, reward)])).map(ok);
    assert.equal(results.filter((r) => !r.replayed).length, 1);
    assert.equal(await credits(pilot), 320);
    assert.equal(await settlements(pilot), 1);
  });

  test('refuses a reward that is not this pilot\'s engine-signed one', async () => {
    const pilot = await newPilot();
    const other = await newPilot();
    for (const reward of [
      rewardFor(other),
      rewardFor(pilot, {}, loginKey),
      { ...rewardFor(pilot), credits: 9999 },
      rewardFor(pilot, { merchantHullTier: 4 }),
      rewardFor(pilot, { credits: 0 }),
      rewardFor(pilot, { giftItems: [tradeGoods(1)] })
    ]) {
      refused(await rescue(pilot, reward), 403, 'npc_rescue_reward_invalid');
    }
    assert.equal((await rescue(pilot, { ...rewardFor(pilot), rescueId: 'rescue-1' })).statusCode, 400);
    assert.equal(await credits(pilot), 0);
    assert.equal(await settlements(pilot), 0);
  });

  test('accepts the proto-JSON spelling of a gift: no faction, no credits', async () => {
    const pilot = await newPilot();
    const { merchantFaction, credits: zero, ...rest } = giftFor(pilot, 1);
    assert.equal(ok(await rescue(pilot, rest)).captainXp, CAPTAIN_XP[1]);
  });

  test('refuses 503 without the claim key', async () => {
    const pilot = await newPilot();
    const { claimKey } = app;
    try {
      app.claimKey = null;
      assert.equal(json(await rescue(pilot, rewardFor(pilot))).error, 'CLAIM_KEY_NOT_CONFIGURED');
    } finally {
      app.claimKey = claimKey;
    }
    assert.equal(await settlements(pilot), 0);
  });
});

describe('A rescue lifts the crew\'s morale', () => {
  // Q08 (Nervous Tell) moves no morale; Q01 (Good-Natured) adds 1 to every gain.
  const hire = (pilot, crewClass, overrides = {}) =>
    addCrew(pilot, { crewClass, quirkId: 'Q08', morale: 60, wageShareBp: 100, ...overrides });
  const row = (member) => app.prisma.crewMember.findUnique({ where: { id: member.id } });
  const moraleAndStreak = async (member) => {
    const { morale, unutilizedStreak } = await row(member);
    return [morale, unutilizedStreak];
  };
  const effectOf = (body, member) => body.crew_morale.find((effect) => effect.crewId === member.id);

  test('paid in credits: everyone gains 2, the Engineer 4 more, and nobody idle is counted or loses', async () => {
    const pilot = await newPilot();
    // Not utilized by a rescue, and past the grace: any other settlement would cost them 6.
    const science = await hire(pilot, 'SCIENCE', { unutilizedStreak: 2 });
    const quartermaster = await hire(pilot, 'QUARTERMASTER', { unutilizedStreak: 5, quirkId: 'Q01' });
    const engineer = await hire(pilot, 'ENGINEER', { unutilizedStreak: 1 });
    const body = ok(await rescue(pilot, rewardFor(pilot)));

    assert.deepEqual(await moraleAndStreak(science), [62, 2]);
    assert.deepEqual(await moraleAndStreak(quartermaster), [63, 5]);
    assert.deepEqual(await moraleAndStreak(engineer), [66, 0]);
    assert.equal(body.crew_morale.length, 3);
    assert.deepEqual(
      [effectOf(body, engineer).moraleBefore, effectOf(body, engineer).morale, effectOf(body, engineer).utilized],
      [60, 66, true]
    );
    assert.deepEqual([effectOf(body, science).moraleBefore, effectOf(body, science).morale], [60, 62]);
    assert.equal(typeof body.token, 'string');
  });

  test('a gift: everyone gains 2, the Engineer included, with a token; a repeat gives nothing', async () => {
    const pilot = await newPilot();
    const science = await hire(pilot, 'SCIENCE', { unutilizedStreak: 2 });
    const engineer = await hire(pilot, 'ENGINEER', { unutilizedStreak: 1, quirkId: 'Q01' });
    const full = await hire(pilot, 'PILOT', { morale: 99 });
    const reward = giftFor(pilot);
    const body = ok(await rescue(pilot, reward));

    assert.deepEqual(await moraleAndStreak(science), [62, 2]);
    assert.deepEqual(await moraleAndStreak(engineer), [63, 1]);
    assert.equal((await row(full)).morale, 100);
    assert.deepEqual([effectOf(body, engineer).moraleBefore, effectOf(body, engineer).morale], [60, 63]);
    assert.equal(typeof body.token, 'string');

    const again = ok(await rescue(pilot, reward));
    assert.equal(again.replayed, true);
    assert.equal('crew_morale' in again, false);
    assert.equal('token' in again, false);
    assert.equal((await row(science)).morale, 62);
  });

  test('resigned, detained and standby members gain nothing', async () => {
    for (const rewardOf of [rewardFor, giftFor]) {
      const pilot = await newPilot();
      const resigned = await hire(pilot, 'SCIENCE', { morale: 0, unutilizedStreak: 3 });
      const detained = await hire(pilot, 'PILOT', { unutilizedStreak: 3, detainedUntil: new Date(Date.now() + 600_000) });
      const standby = await hire(pilot, 'CHEF', { unutilizedStreak: 3, status: 'STANDBY', spaceshipId: null });
      const body = ok(await rescue(pilot, rewardOf(pilot)));

      assert.deepEqual(await moraleAndStreak(resigned), [0, 3]);
      assert.deepEqual(await moraleAndStreak(detained), [60, 3]);
      assert.deepEqual(await moraleAndStreak(standby), [60, 3]);
      assert.equal('crew_morale' in body, false);
    }
  });
});

describe('Trade goods', () => {
  test('are a commodity priced from commodities.json, and not a liquid', () => {
    assert.equal(basePriceOf('TRADE_GOODS'), 150);
    assert.equal(LIQUID_RESOURCE_TYPES.includes('TRADE_GOODS'), false);
  });

  test('a gift loaded by the forced manifest sells at a station at the signed price', async () => {
    const pilot = await newPilot();
    const leaseId = await lease(pilot);
    const session = randomUUID();
    const gift = tradeGoods(3);
    // The engine loads the gift and signs the hold in a forced manifest; the reward pays no credits.
    ok(await relay(pilot, leaseId, session, 1, [gift]));
    ok(await rescue(pilot, giftFor(pilot, 3)));
    assert.deepEqual(await hold(pilot), [stored(gift)]);
    assert.equal(await credits(pilot), 0);

    // 3 units x 150 x purity 1.0 x (1 + 0.2 x grade 1) at an uncontrolled station.
    const signedPrice = 540;
    const saleRecord = signed({
      pilotId: pilot.id, stationId: randomUUID(), items: [gift], totalCredits: signedPrice, soldAtMs: Date.now(),
      nonce: freshNonce(), leaseId, sessionId: session, seq: 2, remaining: []
    }, saleBytes);
    const body = ok(await sell(pilot, saleRecord));
    assert.deepEqual([body.total_credits, body.grossCredits, body.netCredits, body.credits], [signedPrice, signedPrice, signedPrice, signedPrice]);
    assert.deepEqual(body.lots, []);
    assert.equal(await credits(pilot), signedPrice);
    assert.deepEqual(await hold(pilot), []);
  });
});
