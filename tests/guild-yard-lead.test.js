// Guild shipyard leads (eotha-contracts 1.48.0 "Guild shipyard leads", merc-shipyard design §4.8): a pilot learns where a
// mercenary guild shipyard is from rare bought intel, whose gathered voucher the engine answers with a signed
// GuildYardLeadClaim (EOTHA_GUILD_YARD_LEAD_V1) the client relays, from a rescued crew's tip signed as the same claim,
// or from beaten pirates' mercy plea, signed into the fight's CombatOutcomeClaim. This service keeps the lead for the pilot for good, once per shipyard, whichever way came
// first.
import { after, before, describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import {
  app, call, closeApp, credits, dockedReceipt, internalRtseHeaders, json, newPilot, rtseKey, setCredits
} from './helpers.js';
import { CATEGORY, currentHour, setStanding, signedIntelItem, voucherVerifies, clearOfHourBoundary } from './intel-helpers.js';
import env from '../src/config/env.js';
import { CLEARANCES, GUILD_YARD_LEAD_COST_CREDITS, GUILD_YARD_LEAD_SLOTS, INTEL_CATEGORIES } from '../src/config/intel.js';
import {
  GUILD_YARD_LEAD_DOMAIN,
  LEAD_SOURCES,
  canonicalGuildYardLeadPayload,
  guildYardLeadProblem,
  leadClaimFromJson,
  verifyGuildYardLeadClaim
} from '../src/lib/guild-yard-lead.js';
import { CombatOutcomeClaim } from '../src/lib/contracts/combat.js';
import { PenaltyAckStatus, PenaltyDelivery, PenaltyDeliveryAck, PenaltyKind } from '../src/lib/contracts/penalty.js';

beforeEach(clearOfHourBoundary);

const combatEnabled = env.COMBAT_ENABLED;
before(async () => {
  env.COMBAT_ENABLED = true;
  await app.ready();
});
after(async () => {
  env.COMBAT_ENABLED = combatEnabled;
  await closeApp();
});

const OUTCOME = Object.freeze({ VICTORY_CLEAR: 1, VICTORY_ROUTED: 2, DEFEAT_DISABLED: 3, DISENGAGED: 4 });
const ROLE = Object.freeze({ MERCHANT: 1, PIRATE: 3, RAIDER: 4 });
const YARD_H3 = '8828308283fffff';

const u32 = (value) => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; };
const i32 = (value) => { const b = Buffer.alloc(4); b.writeInt32LE(value); return b; };
const u64 = (value) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
const lp = (value) => Buffer.concat([u32(Buffer.byteLength(value)), Buffer.from(value, 'utf8')]);
const flag = (value) => Buffer.from([value ? 1 : 0]);

// --- The contract's fixed vector (eotha-contracts scripts/check-intel-vector.js) -----------------------------------

const YARD_CLAIM_VECTOR =
  '454f5448415f4755494c445f594152445f4c4541445f5631' // domain, 24 bytes
  + '07000000' + '70696c6f742d31' // lp(pilot_id)
  + '24000000' + '35623066366331652d326137642d346333392d396634612d316432653366346135623663' // lp(station_id)
  + '0f000000' + '383832383330383238336666666666' // lp(system_h3)
  + '1f000000' + '696e74656c2d3838323833303832613966666666662d3439373732352d3135' // lp(intel_id)
  + 'c0164230a1010000'; // issued_at_ms 1791811000000
const YARD_CLAIM_SIGNATURE_B64 = 'dh6JQ6/9XP0kB5l8w1M8BnGYwr6Q9R5rQYaAtW/PUBFR9WGtP07lLcde5loo18YpEYy/WaFpAWASSjzHU8T5Dg==';
// The engine key of the vectors: Ed25519 from seed [7; 32].
const vectorKey = createPublicKey(createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
  format: 'der',
  type: 'pkcs8'
}));
// The vector's claim as the client relays it: IntelDetailResponse.guild_yard_lead as camelCase proto-JSON.
const vectorJson = () => ({
  pilotId: 'pilot-1',
  stationId: '5b0f6c1e-2a7d-4c39-9f4a-1d2e3f4a5b6c',
  systemH3: YARD_H3,
  intelId: 'intel-88283082a9fffff-497725-15',
  issuedAtMs: '1791811000000',
  signature: YARD_CLAIM_SIGNATURE_B64
});

describe('EOTHA_GUILD_YARD_LEAD_V1', () => {
  test('signs the contract vector byte for byte and verifies its signature', () => {
    assert.equal(GUILD_YARD_LEAD_DOMAIN.length, 24);
    const claim = leadClaimFromJson(vectorJson());
    assert.equal(canonicalGuildYardLeadPayload(claim).toString('hex'), YARD_CLAIM_VECTOR);
    assert.equal(verifyGuildYardLeadClaim(claim, vectorKey), true);
  });

  test('any signed field changed breaks the signature', () => {
    const claim = leadClaimFromJson(vectorJson());
    for (const change of [
      { pilotId: 'pilot-2' },
      { stationId: 'c3a9d7f0-8b14-4e62-a5d1-7f9e0b2c4d68' },
      { systemH3: '8828308281fffff' },
      { intelId: 'intel-88283082a9fffff-497725-14' },
      { issuedAtMs: 1791811000001 }
    ]) {
      assert.equal(verifyGuildYardLeadClaim({ ...claim, ...change }, vectorKey), false, JSON.stringify(change));
    }
    assert.equal(verifyGuildYardLeadClaim({ ...claim, signature: Buffer.alloc(64) }, vectorKey), false);
    assert.equal(verifyGuildYardLeadClaim({ ...claim, signature: claim.signature.subarray(0, 63) }, vectorKey), false);
    assert.equal(verifyGuildYardLeadClaim(claim, null), false);
  });

  test('reads only a claim of the right shape', () => {
    for (const bad of [
      null, [], 'claim',
      { ...vectorJson(), pilotId: 7 },
      { ...vectorJson(), issuedAtMs: -1 },
      { ...vectorJson(), issuedAtMs: '1.5' },
      { ...vectorJson(), issuedAtMs: 2 ** 60 },
      { ...vectorJson(), signature: undefined },
      { ...vectorJson(), signature: '!!' },
      { ...vectorJson(), intelId: 'x'.repeat(257) }
    ]) {
      assert.equal(leadClaimFromJson(bad), null, JSON.stringify(bad));
    }
    // An omitted zero value reads as zero, as proto-JSON leaves it out.
    const { issuedAtMs: _issued, ...noTime } = vectorJson();
    assert.equal(leadClaimFromJson(noTime).issuedAtMs, 0);
  });

  test('keeps the contract\'s verifier rules', () => {
    const claim = leadClaimFromJson(vectorJson());
    assert.equal(guildYardLeadProblem(claim, 'pilot-1'), null);
    assert.match(guildYardLeadProblem(claim, 'pilot-2'), /another pilot/);
    assert.match(guildYardLeadProblem({ ...claim, pilotId: '' }, ''), /pilot_id is empty/);
    assert.match(guildYardLeadProblem({ ...claim, intelId: '' }, 'pilot-1'), /intel_id is empty/);
    for (const stationId of ['', '5B0F6C1E-2A7D-4C39-9F4A-1D2E3F4A5B6C', '5b0f6c1e2a7d4c399f4a1d2e3f4a5b6c']) {
      assert.match(guildYardLeadProblem({ ...claim, stationId }, 'pilot-1'), /station_id/, stationId);
    }
    for (const systemH3 of ['', '8828308283FFFFF', '8828308283ffff', '8828308283fffffa']) {
      assert.match(guildYardLeadProblem({ ...claim, systemH3 }, 'pilot-1'), /system_h3/, systemH3);
    }
  });
});

// --- The lead as intel ---------------------------------------------------------------------------------------------

describe('the guild shipyard lead in the Station Intel pool', () => {
  test('is category 10, bought for 500 at slot pool_size + 3, and read by the bands that read a raider hideout', () => {
    assert.equal(INTEL_CATEGORIES.INTEL_CATEGORY_GUILD_YARD_LEAD, 10);
    assert.equal(GUILD_YARD_LEAD_COST_CREDITS, 500);
    assert.deepEqual(GUILD_YARD_LEAD_SLOTS, [8 + 3, 10 + 3, 12 + 3]);
    for (const [name, band] of Object.entries(CLEARANCES)) {
      assert.equal(band.categories.includes(10), band.categories.includes(INTEL_CATEGORIES.INTEL_CATEGORY_RAIDER_HIDEOUT), name);
    }
  });

  const leadItem = (receipt, slotIndex, patch = {}) => signedIntelItem({
    stationEntityId: receipt.dockedEntityId, systemH3: receipt.systemH3, slotIndex, category: CATEGORY.YARD_LEAD,
    baseCostCredits: 500, intelId: `intel-${receipt.dockedEntityId}-${currentHour()}-${slotIndex}`, ...patch
  });
  const gather = (pilot, receipt, item, expectedCostCredits) =>
    call(pilot, 'POST', '/game/intel/gather', { item, expectedCostCredits, dockedReceipt: receipt });
  const richPilot = async (balance) => {
    const pilot = await newPilot('Lead');
    await setCredits(pilot, balance);
    return pilot;
  };

  test('sells a lead in the slot of an 8, 10 or 12 item pool for 500, with a voucher for category 10', async () => {
    for (const slot of [11, 13, 15]) {
      const pilot = await richPilot(1000);
      const receipt = dockedReceipt(pilot);
      const res = await gather(pilot, receipt, { ...leadItem(receipt, slot), category: 'INTEL_CATEGORY_GUILD_YARD_LEAD' }, 500);
      assert.equal(res.statusCode, 200, `slot ${slot}: ${res.body}`);
      const { item, voucher, credits_charged: charged } = json(res);
      assert.equal(item.category, 'INTEL_CATEGORY_GUILD_YARD_LEAD');
      assert.equal(item.slot_index, slot);
      assert.equal(charged, 500);
      assert.equal(voucher.category, 10);
      assert.equal(voucherVerifies(voucher), true);
      // The unsigned detail relayed with it, the shipyard's name included, is never echoed.
      assert.ok(!res.body.includes('FORGED'));
      assert.equal(await credits(pilot), 500);
    }
  });

  test('refuses a free lead, one at another price and one out of its slot, charging nothing', async () => {
    const pilot = await richPilot(1000);
    const receipt = dockedReceipt(pilot);
    const refused = [
      [leadItem(receipt, 13, { isFreeAmbient: true, baseCostCredits: 0 }), 0],
      [leadItem(receipt, 13, { baseCostCredits: 250 }), 250],
      [leadItem(receipt, 13, { baseCostCredits: 100 }), 100],
      ...[0, 7, 10, 12, 14, 16].map((slot) => [leadItem(receipt, slot), 500])
    ];
    for (const [item, price] of refused) {
      const res = await gather(pilot, receipt, item, price);
      assert.equal(res.statusCode, 403, `slot ${item.slotIndex} price ${item.baseCostCredits}: ${res.body}`);
      assert.equal(json(res).code, 'intel_item_invalid');
    }
    assert.equal(await credits(pilot), 1000);
  });

  test('is not shown to a Probationary pilot, and costs a Registered Operative the list price', async () => {
    const probationary = await richPilot(1000);
    await setStanding(probationary, 'alpha', -200);
    const lowReceipt = dockedReceipt(probationary, { controllingFactionId: 'alpha' });
    const hidden = await gather(probationary, lowReceipt, leadItem(lowReceipt, 15), 625);
    assert.equal(hidden.statusCode, 404, hidden.body);
    assert.equal(json(hidden).code, 'unknown_intel_item');
    assert.equal(await credits(probationary), 1000);

    const operative = await richPilot(1000);
    await setStanding(operative, 'alpha', 200);
    const receipt = dockedReceipt(operative, { controllingFactionId: 'alpha' });
    const res = await gather(operative, receipt, leadItem(receipt, 15), 500);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await credits(operative), 500);
  });
});

// --- Relaying a bought lead ----------------------------------------------------------------------------------------

/** A GuildYardLeadClaim the engine signed for `pilot`, as the client relays it; `overrides` replace any field first. */
function leadClaim(pilot, overrides = {}, signer = rtseKey) {
  const claim = {
    pilotId: pilot.id,
    stationId: randomUUID(),
    systemH3: YARD_H3,
    intelId: `intel-${randomUUID()}-${currentHour()}-15`,
    issuedAtMs: Date.now() - 1_000,
    ...overrides
  };
  const bytes = Buffer.concat([
    Buffer.from('EOTHA_GUILD_YARD_LEAD_V1', 'ascii'), lp(claim.pilotId), lp(claim.stationId), lp(claim.systemH3),
    lp(claim.intelId), u64(claim.issuedAtMs)
  ]);
  return { ...claim, issuedAtMs: String(claim.issuedAtMs), signature: sign(null, bytes, signer).toString('base64') };
}
const relayLead = (pilot, claim) => call(pilot, 'POST', '/game/intel/guild-yard-lead', { claim });
const leadsOf = async (pilot) => {
  const res = await call(pilot, 'GET', '/game/intel/guild-yards');
  assert.equal(res.statusCode, 200, res.body);
  return json(res).guild_yards;
};

describe('POST /game/intel/guild-yard-lead', () => {
  test('keeps a bought lead for good, once per shipyard, from anywhere', async () => {
    const pilot = await newPilot('Lead');
    assert.deepEqual(await leadsOf(pilot), []);
    const claim = leadClaim(pilot);
    const first = await relayLead(pilot, claim);
    assert.equal(first.statusCode, 200, first.body);
    const lead = { station_id: claim.stationId, system_h3: YARD_H3, source: LEAD_SOURCES.INTEL, learned_at_ms: Number(claim.issuedAtMs) };
    assert.deepEqual(json(first), { lead, is_new: true });

    // Relaying it again, or another lead to the same shipyard, changes nothing.
    assert.deepEqual(json(await relayLead(pilot, claim)), { lead, is_new: false });
    const again = leadClaim(pilot, { stationId: claim.stationId, intelId: 'intel-later', issuedAtMs: Date.now() });
    assert.deepEqual(json(await relayLead(pilot, again)), { lead, is_new: false });

    const other = leadClaim(pilot);
    assert.equal(json(await relayLead(pilot, other)).is_new, true);
    const row = await app.prisma.knownGuildYard.findUnique({ where: { playerId_stationId: { playerId: pilot.id, stationId: claim.stationId } } });
    assert.equal(row.sourceRef, claim.intelId);
    assert.deepEqual((await leadsOf(pilot)).map((held) => held.station_id), [claim.stationId, other.stationId]);
    // A lead is the pilot's own.
    assert.deepEqual(await leadsOf(await newPilot('Lead')), []);
  });

  const rescueIntelId = () => `rescue-${randomBytes(16).toString('hex')}`;

  test('keeps a rescued crew\'s tip as RESCUE', async () => {
    const pilot = await newPilot('Lead');
    const claim = leadClaim(pilot, { intelId: rescueIntelId() });
    const res = await relayLead(pilot, claim);
    assert.equal(res.statusCode, 200, res.body);
    const lead = { station_id: claim.stationId, system_h3: YARD_H3, source: 'RESCUE', learned_at_ms: Number(claim.issuedAtMs) };
    assert.deepEqual(json(res), { lead, is_new: true });
    assert.deepEqual(await leadsOf(pilot), [lead]);
    const row = await app.prisma.knownGuildYard.findUnique({ where: { playerId_stationId: { playerId: pilot.id, stationId: claim.stationId } } });
    assert.equal(row.sourceRef, claim.intelId);
  });

  const merchantIntelId = () => `merchant-${randomBytes(16).toString('hex')}`;

  test('keeps a merchant\'s tip as MERCHANT', async () => {
    const pilot = await newPilot('Lead');
    const claim = leadClaim(pilot, { intelId: merchantIntelId() });
    const res = await relayLead(pilot, claim);
    assert.equal(res.statusCode, 200, res.body);
    const lead = { station_id: claim.stationId, system_h3: YARD_H3, source: 'MERCHANT', learned_at_ms: Number(claim.issuedAtMs) };
    assert.deepEqual(json(res), { lead, is_new: true });
    assert.deepEqual(await leadsOf(pilot), [lead]);
    const row = await app.prisma.knownGuildYard.findUnique({ where: { playerId_stationId: { playerId: pilot.id, stationId: claim.stationId } } });
    assert.equal(row.sourceRef, claim.intelId);
  });

  test('takes a malformed merchant- id as the ordinary form', async () => {
    const pilot = await newPilot('Lead');
    const hex = 'b2'.repeat(16);
    for (const intelId of [
      'merchant-', `merchant-${hex.slice(1)}`, `merchant-${hex}0`, `merchant-${hex.toUpperCase()}`,
      `merchant-${hex.slice(1)}g`, `Merchant-${hex}`, `x-merchant-${hex}`, `merchant-${hex}\n`
    ]) {
      const res = await relayLead(pilot, leadClaim(pilot, { intelId }));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).lead.source, LEAD_SOURCES.INTEL, JSON.stringify(intelId));
    }
  });

  test('takes a malformed rescue- id as the ordinary form', async () => {
    const pilot = await newPilot('Lead');
    const hex = 'a1'.repeat(16);
    for (const intelId of [
      'rescue-', `rescue-${hex.slice(1)}`, `rescue-${hex}0`, `rescue-${hex.toUpperCase()}`,
      `rescue-${hex.slice(1)}g`, `Rescue-${hex}`, `x-rescue-${hex}`, `rescue-${hex}\n`
    ]) {
      const res = await relayLead(pilot, leadClaim(pilot, { intelId }));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).lead.source, LEAD_SOURCES.INTEL, JSON.stringify(intelId));
    }
  });

  test('a second lead to a known shipyard changes nothing, a tip or a bought one', async () => {
    for (const [firstId, secondId, source] of [
      [rescueIntelId(), rescueIntelId(), 'RESCUE'],
      [rescueIntelId(), 'intel-later', 'RESCUE'],
      ['intel-first', rescueIntelId(), 'INTEL'],
      [merchantIntelId(), rescueIntelId(), 'MERCHANT'],
      ['intel-first', merchantIntelId(), 'INTEL']
    ]) {
      const pilot = await newPilot('Lead');
      const first = leadClaim(pilot, { intelId: firstId });
      const held = json(await relayLead(pilot, first)).lead;
      assert.equal(held.source, source);
      const second = leadClaim(pilot, { stationId: first.stationId, intelId: secondId, issuedAtMs: Date.now() });
      assert.deepEqual(json(await relayLead(pilot, second)), { lead: held, is_new: false });
      assert.deepEqual(await leadsOf(pilot), [held]);
      const row = await app.prisma.knownGuildYard.findUnique({ where: { playerId_stationId: { playerId: pilot.id, stationId: first.stationId } } });
      assert.equal(row.sourceRef, firstId);
    }
  });

  test('refuses a lead not signed by the engine, another pilot\'s, a malformed one, and one breaking the contract', async () => {
    const pilot = await newPilot('Lead');
    const stranger = await newPilot('Lead');
    const { privateKey: forger } = generateKeyPairSync('ed25519');
    const refusals = [
      [leadClaim(pilot, {}, forger), 403, 'guild_yard_lead_invalid'],
      [{ ...leadClaim(pilot), systemH3: '8828308281fffff' }, 403, 'guild_yard_lead_invalid'],
      [leadClaim(stranger), 403, 'guild_yard_lead_invalid'],
      [leadClaim(pilot, { stationId: 'not-a-uuid' }), 403, 'guild_yard_lead_invalid'],
      [leadClaim(pilot, { systemH3: '8828308283FFFFF' }), 403, 'guild_yard_lead_invalid'],
      [leadClaim(pilot, { intelId: '' }), 403, 'guild_yard_lead_invalid'],
      [{ ...leadClaim(pilot), issuedAtMs: 'soon' }, 400, 'guild_yard_lead_malformed'],
      [{ ...leadClaim(pilot), signature: 7 }, 400, 'guild_yard_lead_malformed']
    ];
    for (const [claim, status, code] of refusals) {
      const res = await relayLead(pilot, claim);
      assert.equal(res.statusCode, status, res.body);
      assert.equal(json(res).code, code);
    }
    assert.equal(json(await relayLead(stranger, leadClaim(pilot))).problem, 'pilot_id is another pilot\'s');
    assert.deepEqual(await leadsOf(pilot), []);
    assert.deepEqual(await leadsOf(stranger), []);
    assert.equal((await call(pilot, 'POST', '/game/intel/guild-yard-lead', {})).statusCode, 400);
  });
});

// --- The target tag (1.66.0) ----------------------------------------------------------------------------------------

const newTag = () => randomBytes(16).toString('base64');
const tagged = (lead) => [lead.station_id, lead.target_tag];
// Not one is 16 bytes of base64.
const MALFORMED_TAGS = [
  '', 'AAAA', randomBytes(15).toString('base64'), randomBytes(17).toString('base64'), 'x'.repeat(200), '!'.repeat(24), 7, null, {}, []
];

describe('the shipyard target tag', () => {
  test('is stored from bought intel and from a rescue tip, and returned in base64', async () => {
    for (const intelId of ['intel-tagged', `rescue-${randomBytes(16).toString('hex')}`]) {
      const pilot = await newPilot('Tag');
      const tag = newTag();
      const claim = { ...leadClaim(pilot, { intelId }), targetTag: tag };
      const res = await relayLead(pilot, claim);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).lead.target_tag, tag);
      assert.deepEqual((await leadsOf(pilot)).map(tagged), [[claim.stationId, tag]]);
    }
  });

  test('takes any base64 form of 16 bytes and answers the padded standard one', async () => {
    const pilot = await newPilot('Tag');
    const bytes = Buffer.alloc(16, 0xfb);
    const res = await relayLead(pilot, { ...leadClaim(pilot), targetTag: bytes.toString('base64url') });
    assert.equal(json(res).lead.target_tag, bytes.toString('base64'));
  });

  test('is filled by a later authentic lead and never replaced', async () => {
    const pilot = await newPilot('Tag');
    const first = leadClaim(pilot);
    const stationId = first.stationId;
    assert.equal('target_tag' in json(await relayLead(pilot, first)).lead, false);

    // A forged lead fills nothing.
    const { privateKey: forger } = generateKeyPairSync('ed25519');
    assert.equal((await relayLead(pilot, { ...leadClaim(pilot, { stationId }, forger), targetTag: newTag() })).statusCode, 403);
    assert.equal('target_tag' in (await leadsOf(pilot))[0], false);

    const tag = newTag();
    const filled = json(await relayLead(pilot, { ...leadClaim(pilot, { stationId, intelId: 'intel-later' }), targetTag: tag }));
    assert.equal(filled.is_new, false);
    assert.equal(filled.lead.target_tag, tag);
    // Nothing else of the first lead changes.
    assert.equal(filled.lead.learned_at_ms, Number(first.issuedAtMs));
    const row = await app.prisma.knownGuildYard.findUnique({ where: { playerId_stationId: { playerId: pilot.id, stationId } } });
    assert.equal(row.sourceRef, first.intelId);

    for (const targetTag of [newTag(), '', undefined]) {
      const res = await relayLead(pilot, { ...leadClaim(pilot, { stationId }), targetTag });
      assert.equal(json(res).lead.target_tag, tag);
    }
  });

  test('counts a malformed one as empty without failing the lead', async () => {
    const pilot = await newPilot('Tag');
    for (const targetTag of MALFORMED_TAGS) {
      const res = await relayLead(pilot, { ...leadClaim(pilot), targetTag });
      assert.equal(res.statusCode, 200, `${JSON.stringify(targetTag)}: ${res.body}`);
      assert.equal('target_tag' in json(res).lead, false, JSON.stringify(targetTag));
    }
  });

  // The tag is added to the relayed JSON, as it is not signed.
  const settleTagged = (pilot, claim, tag) =>
    call(pilot, 'POST', '/game/combat/settle', { claim: { ...CombatOutcomeClaim.toJSON(claim), revealedGuildYardTargetTag: tag } });

  test('is stored from a mercy plea', async () => {
    const pilot = await newPilot('Tag');
    const yard = randomUUID();
    const tag = newTag();
    const res = await settleTagged(pilot, mercyClaim(pilot, { yard }), tag);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual((await leadsOf(pilot)).map(tagged), [[yard, tag]]);
  });

  test('a mercy plea settles with a malformed or missing one, which a repeat or a later fight then fills', async () => {
    const pilot = await newPilot('Tag');
    const yard = randomUUID();
    const claim = mercyClaim(pilot, { yard });
    const res = await settleTagged(pilot, claim, 'not a tag');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual((await leadsOf(pilot)).map(tagged), [[yard, undefined]]);

    const tag = newTag();
    assert.equal(json(await settleTagged(pilot, claim, tag)).replayed, true);
    assert.deepEqual((await leadsOf(pilot)).map(tagged), [[yard, tag]]);
    await settleTagged(pilot, mercyClaim(pilot, { yard }), newTag());
    assert.deepEqual((await leadsOf(pilot)).map(tagged), [[yard, tag]]);

    const other = await newPilot('Tag');
    await settle(other, mercyClaim(other, { yard }));
    const later = newTag();
    await settleTagged(other, mercyClaim(other, { yard }), later);
    assert.deepEqual((await leadsOf(other)).map(tagged), [[yard, later]]);
  });
});

// --- The mercy plea ------------------------------------------------------------------------------------------------

// The combat claim's signed bytes, assembled here independently of src/lib/combat-settlement.js.
const combatBytes = (c) => Buffer.concat([
  Buffer.from('EOTHA_COMBAT_OUTCOME_V1', 'ascii'), lp(c.pilotId), lp(c.shipId), Buffer.from(c.combatId), lp(c.systemH3),
  u32(c.outcome), u32(c.primaryEnemyRole), lp(c.primaryEnemyFaction), flag(c.playerInitiated), u32(c.enemiesDisabled),
  u32(c.beatsElapsed), u32(c.rewardCredits), u32(c.captainXp), u32(c.penaltyCredits), i32(c.factionRepDelta),
  lp(c.repTargetFaction), u32(c.stationLockoutMin), flag(c.issueCustomsCitation), u32(c.hullEndPct),
  u32(c.componentWear.length), ...c.componentWear.flatMap((w) => [u32(w.componentType), u32(w.wearPct)]),
  u32(c.injuredCrewIds.length), u32(c.usedCrewIds.length), u32(c.salvageLots.length),
  lp(c.bountyMissionId), u32(c.restoreDurationMs), u64(c.completedAtMs), Buffer.from(c.nonce),
  ...(c.fineCredits ? [u32(c.fineCredits)] : []),
  ...(c.lockoutStationIds.length ? [u32(c.lockoutStationIds.length), ...c.lockoutStationIds.map(lp)] : []),
  ...(c.crimeGuildId ? [lp(c.crimeGuildId)] : []),
  ...(c.revealedGuildYardId ? [lp(c.revealedGuildYardId), lp(c.revealedGuildYardH3)] : [])
]);

/** A won pirate fight the engine signed for `pilot`, its pirates giving away the shipyard `yard`. */
function mercyClaim(pilot, { yard = randomUUID(), ...overrides } = {}) {
  const message = CombatOutcomeClaim.fromPartial({
    pilotId: pilot.id,
    combatId: randomBytes(16),
    systemH3: '8828308281fffff',
    outcome: OUTCOME.VICTORY_ROUTED,
    primaryEnemyRole: ROLE.PIRATE,
    primaryEnemyFaction: 'independent',
    enemiesDisabled: 2,
    beatsElapsed: 5,
    hullEndPct: 90,
    nonce: randomBytes(16),
    revealedGuildYardId: yard,
    revealedGuildYardH3: YARD_H3,
    ...overrides,
    completedAtMs: String(overrides.completedAtMs ?? Date.now() - 1_000)
  });
  return { ...message, signature: sign(null, combatBytes(message), rtseKey) };
}
const settle = (pilot, claim) => call(pilot, 'POST', '/game/combat/settle', { claim: CombatOutcomeClaim.toJSON(claim) });

describe('the mercy plea', () => {
  test('keeps the shipyard beaten pirates give away as the pilot\'s lead, once', async () => {
    const pilot = await newPilot('Mercy');
    const yard = randomUUID();
    const claim = mercyClaim(pilot, { yard });
    const res = await settle(pilot, claim);
    assert.equal(res.statusCode, 200, res.body);
    const completedAtMs = Number(claim.completedAtMs);
    const held = { stationId: yard, systemH3: YARD_H3, source: 'MERCY_PLEA', learnedAtMs: completedAtMs };
    assert.deepEqual(json(res).guildYardLead, { ...held, isNew: true });
    assert.deepEqual(await leadsOf(pilot), [{ station_id: yard, system_h3: YARD_H3, source: 'MERCY_PLEA', learned_at_ms: completedAtMs }]);
    const row = await app.prisma.knownGuildYard.findUnique({ where: { playerId_stationId: { playerId: pilot.id, stationId: yard } } });
    assert.equal(row.sourceRef, Buffer.from(claim.nonce).toString('hex'));

    // The same claim again is a repeat, answered as first committed.
    const repeat = json(await settle(pilot, claim));
    assert.equal(repeat.replayed, true);
    assert.deepEqual(repeat.guildYardLead, { ...held, isNew: true });
    // Another fight giving the same yard away, and bought intel naming it, change nothing.
    assert.deepEqual(json(await settle(pilot, mercyClaim(pilot, { yard }))).guildYardLead, { ...held, isNew: false });
    const bought = json(await relayLead(pilot, leadClaim(pilot, { stationId: yard })));
    assert.equal(bought.is_new, false);
    assert.equal(bought.lead.source, 'MERCY_PLEA');
    assert.equal((await leadsOf(pilot)).length, 1);
  });

  test('a claim revealing no shipyard settles as before, with no lead', async () => {
    const pilot = await newPilot('Mercy');
    const res = await settle(pilot, mercyClaim(pilot, { yard: '', revealedGuildYardH3: '' }));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).guildYardLead, null);
    assert.deepEqual(await leadsOf(pilot), []);
  });

  test('refuses a revealed shipyard the contract does not allow, and the claim with it', async () => {
    const pilot = await newPilot('Mercy');
    const refused = [
      [{ revealedGuildYardH3: '' }, /only one of/],
      [{ yard: '', revealedGuildYardH3: YARD_H3 }, /only one of/],
      [{ yard: 'C3A9D7F0-8B14-4E62-A5D1-7F9E0B2C4D68' }, /revealed_guild_yard_id/],
      [{ revealedGuildYardH3: '8828308283ffff' }, /revealed_guild_yard_h3/],
      [{ outcome: OUTCOME.DISENGAGED }, /victory over pirates/],
      [{ outcome: OUTCOME.DEFEAT_DISABLED, restoreDurationMs: 120_000 }, /victory over pirates/],
      [{ primaryEnemyRole: ROLE.RAIDER }, /victory over pirates/],
      [{ primaryEnemyRole: ROLE.MERCHANT }, /victory over pirates/]
    ];
    for (const [overrides, problem] of refused) {
      const res = await settle(pilot, mercyClaim(pilot, overrides));
      assert.equal(res.statusCode, 403, `${JSON.stringify(overrides)}: ${res.body}`);
      assert.equal(json(res).code, 'combat_claim_invalid');
      assert.match(json(res).problem, problem);
    }
    assert.deepEqual(await leadsOf(pilot), []);
    assert.equal(await app.prisma.combatLedger.count({ where: { pilotId: pilot.id } }), 0);
  });

  test('a relay that drops or changes the revealed shipyard no longer verifies', async () => {
    const pilot = await newPilot('Mercy');
    const claim = mercyClaim(pilot);
    for (const change of [{ revealedGuildYardId: '', revealedGuildYardH3: '' }, { revealedGuildYardId: randomUUID() }, { revealedGuildYardH3: '8828308281fffff' }]) {
      const res = await settle(pilot, { ...claim, ...change });
      assert.equal(res.statusCode, 403, JSON.stringify(change));
      assert.equal(json(res).code, 'combat_claim_invalid');
    }
    assert.deepEqual(await leadsOf(pilot), []);
  });

  test('a lead the engine delivers itself, with a fight that cost the pilot, is kept too', async () => {
    const pilot = await newPilot('Mercy');
    await setCredits(pilot, 1000);
    const yard = randomUUID();
    const claim = mercyClaim(pilot, { yard, penaltyCredits: 100 });
    const delivery = PenaltyDelivery.create({
      deliveryId: `COMBAT_OUTCOME:${claim.pilotId}:${Buffer.from(claim.nonce).toString('hex')}`,
      kind: PenaltyKind.PENALTY_KIND_COMBAT_OUTCOME,
      emittedAtMs: claim.completedAtMs,
      combatOutcome: claim
    });
    const res = await app.inject({
      method: 'POST',
      url: '/internal/v1/rtse/penalty-events',
      headers: { ...internalRtseHeaders, 'content-type': 'application/x-protobuf' },
      payload: Buffer.from(PenaltyDelivery.encode(delivery).finish())
    });
    assert.equal(res.statusCode, 200, res.body);
    const raw = Buffer.isBuffer(res.rawPayload) ? res.rawPayload : Buffer.from(res.body, 'binary');
    assert.equal(PenaltyDeliveryAck.decode(raw).status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
    assert.deepEqual((await leadsOf(pilot)).map((lead) => [lead.station_id, lead.source]), [[yard, 'MERCY_PLEA']]);
    assert.equal(await credits(pilot), 900);
  });
});
