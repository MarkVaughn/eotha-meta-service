// Assault missions into contested zones (eotha-contracts 1.83.0): the offer's assault suffix, the standing it needs, the
// one place the two types share, and the claim of a run that was won or withdrawn from.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { addCrew, app, call, closeApp, json, newPilot, receiptAtOrigin, rtseKey, signedOffer } from './helpers.js';
import { canonicalClaimPayload, verifyClaimSignature } from '../src/lib/mission-claim.js';
import { verifyMissionOffer } from '../src/lib/mission-offer.js';
import { MISSION_LIMITS, missionLimits, underMissionLimit } from '../src/config/missions.js';

const SKIRMISH = 'MISSION_TYPE_BORDER_SKIRMISH';
const ASSAULT = 'MISSION_TYPE_OPEN_ASSAULT';

// The engine key of the contract's vectors: Ed25519 from seed [7; 32].
const vectorKey = createPublicKey(createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
  format: 'der',
  type: 'pkcs8'
}));

// The "open-assault" vector of eotha-contracts testdata/relay/mission_offer_golden.json.
const vectorOffer = () => ({
  mission_id: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c',
  type: ASSAULT,
  title: 'Open assault on SYS-3082A9',
  description: 'Break the beta line in SYS-3082A9.',
  origin_station_id: '2fe1f208-c003-44c5-929e-1b020d5a2e47',
  origin_system_h3: '8828308283fffff',
  destination_station_id: '2fe1f208-c003-44c5-929e-1b020d5a2e47',
  destination_system_h3: '88283082a9fffff',
  destination_node_h3: '8c283082a9001ff',
  destination_lat: 37.78125,
  destination_lng: -122.40625,
  distance_hexes: 2,
  required_berths: 0,
  duration_limit_ms: 3600000,
  reward_credits: 20000,
  reputation_change: 50,
  faction_id: 'alpha',
  expires_at_ms: 1791812800000,
  offered_at_ms: 1791811000000,
  pilot_id: 'pilot-1',
  signature: 'NCDVAHYSfnIftSXpc7rjhenyeZdd5pDIvGHIeeP0ndHvk48DDC4MnwoOXPQVHTTLa79G6PSFot5Dhvhu7eYECA==',
  required_standing_score: 450,
  recommended_ship_tier: 4
});

// The "assault-withdrawal" vector of testdata/relay/mission_completion_claim_golden.json.
const WITHDRAWAL_VECTOR = {
  missionId: 'm1', playerShipId: 'ship', destinationStationId: 'st', acceptedAtMs: 1700000100000,
  completedAtMs: 1700000400000, rewardCredits: 8000, reputationChange: 25, withdrawnAfterWave: 1,
  signature: 'SlHZKKjDXONdXWK2iAXiWFBPJ8b+vSexqYCgcDWE1a5oL5cIIw3F/KFnfmXZg0gV8idbdB5VJms66Mt368DMCQ=='
};

// As the engine builds one: a V1 offer by alpha or beta, handed in at its origin, with no berths.
const assaultOffer = (pilot, overrides = {}) => {
  const origin = overrides.origin_station_id ?? '2fe1f208-c003-44c5-929e-1b020d5a2e47';
  return signedOffer(pilot, {
    type: SKIRMISH,
    title: 'Border skirmish',
    origin_station_id: origin,
    destination_station_id: origin,
    required_berths: 0,
    duration_limit_ms: 3_600_000,
    reward_credits: 3000,
    reputation_change: 50,
    faction_id: 'alpha',
    required_standing_score: 150,
    recommended_ship_tier: 4,
    ...overrides
  });
};

const setStanding = (pilot, factionId, standing) => app.prisma.playerReputation.upsert({
  where: { playerId_factionId: { playerId: pilot.id, factionId } },
  update: { standing },
  create: { playerId: pilot.id, factionId, standing }
});

// A pilot with working weapons who stands `standing` with alpha.
async function assaultPilot(standing = 150) {
  const pilot = await newPilot();
  await call(pilot, 'GET', '/ship/loadout'); // creates the ship row
  await app.prisma.shipComponentRecord.updateMany({ where: { spaceship: { playerId: pilot.id }, type: 'WEAPONS' }, data: { tier: 1, healthPct: 100 } });
  await setStanding(pilot, 'alpha', standing);
  return pilot;
}

const accept = (pilot, offer) =>
  call(pilot, 'POST', '/game/missions/accept', { offer, dockedReceipt: receiptAtOrigin(pilot, offer) });
async function acceptOk(pilot, offer = assaultOffer(pilot)) {
  const res = await accept(pilot, offer);
  assert.equal(res.statusCode, 200, res.body);
  return json(res).active;
}
const held = async (pilot) => json(await call(pilot, 'GET', '/game/missions/active'));

function signedClaim(pilot, active, overrides = {}) {
  const claim = {
    missionId: active.mission_id,
    playerShipId: pilot.id,
    destinationStationId: active.offer.destination_station_id,
    acceptedAtMs: active.accepted_at_ms,
    completedAtMs: active.accepted_at_ms + 60_000,
    rewardCredits: active.offer.reward_credits,
    reputationChange: active.offer.reputation_change,
    ...overrides
  };
  claim.durationTakenMs = claim.completedAtMs - claim.acceptedAtMs;
  claim.signature = sign(null, canonicalClaimPayload(claim), rtseKey).toString('base64');
  return claim;
}
const complete = (pilot, claim) => call(pilot, 'POST', '/game/missions/complete', { claim });
const completedRow = (pilot) => app.prisma.completedMission.findFirst({ where: { playerId: pilot.id } });
const ledgerReasons = async (pilot) => ({
  credits: (await app.prisma.creditLedger.findMany({ where: { playerId: pilot.id, reason: { startsWith: 'MISSION' } } })).map((row) => row.reason),
  reputation: (await app.prisma.reputationLedger.findMany({ where: { playerId: pilot.id, reason: { startsWith: 'MISSION' } } })).map((row) => row.reason)
});

describe('assault missions', () => {
  before(async () => { await app.ready(); });
  after(async () => { await closeApp(); });

  test('the offer verifies the contract vector: the required standing is signed, the recommended tier is not', () => {
    const offer = vectorOffer();
    assert.equal(verifyMissionOffer(offer, vectorKey), true);
    assert.equal(verifyMissionOffer({ ...offer, required_standing_score: 449 }, vectorKey), false);
    assert.equal(verifyMissionOffer({ ...offer, type: SKIRMISH }, vectorKey), false);
    assert.equal(verifyMissionOffer({ ...offer, recommended_ship_tier: 1 }, vectorKey), true);
    // No other type can require a standing.
    const passage = signedOffer('pilot-1');
    assert.equal(verifyMissionOffer(passage, app.claimKey.key), true);
    assert.equal(verifyMissionOffer({ ...passage, required_standing_score: 150 }, app.claimKey.key), false);
  });

  test('the withdrawal is signed after the claim layout, matching the contract vector', () => {
    assert.equal(verifyClaimSignature(WITHDRAWAL_VECTOR, vectorKey), true);
    assert.equal(verifyClaimSignature({ ...WITHDRAWAL_VECTOR, withdrawnAfterWave: 0 }, vectorKey), false);
    assert.equal(verifyClaimSignature({ ...WITHDRAWAL_VECTOR, withdrawnAfterWave: 2 }, vectorKey), false);
  });

  test('a pilot below the signed standing is refused, and at it takes the mission with both fields passed on', async () => {
    const pilot = await assaultPilot(149);
    const offer = assaultOffer(pilot);
    const refused = await accept(pilot, offer);
    assert.equal(refused.statusCode, 403, refused.body);
    assert.deepEqual(json(refused), {
      error: 'This mission needs a standing of 150 with its sponsor (yours is 149).',
      code: 'mission_standing_too_low', factionId: 'alpha', requiredStanding: 150, standing: 149
    });
    assert.deepEqual((await held(pilot)).missions, []);

    await setStanding(pilot, 'alpha', 150);
    const active = await acceptOk(pilot, offer);
    assert.deepEqual(active.offer, offer);
    assert.deepEqual((await held(pilot)).missions[0].offer, offer);
  });

  test('needs a ship with working weapons', async () => {
    const pilot = await newPilot();
    await setStanding(pilot, 'alpha', 450);
    const res = await accept(pilot, assaultOffer(pilot, { type: ASSAULT, required_standing_score: 450 }));
    assert.equal(res.statusCode, 403, res.body);
    assert.deepEqual(json(res), { error: 'Assault missions need an armed ship.', code: 'armed_ship_required' });
  });

  test('the two types share one place', async () => {
    const skirmish = { type: SKIRMISH };
    assert.equal(missionLimits([skirmish])[ASSAULT], 0);
    assert.equal(missionLimits([skirmish])[SKIRMISH], 1);
    assert.equal(underMissionLimit([skirmish], ASSAULT), false);
    assert.equal(missionLimits([skirmish], 1).MISSION_TYPE_RESEARCH, MISSION_LIMITS.MISSION_TYPE_RESEARCH + 1);

    const pilot = await assaultPilot(450);
    await acceptOk(pilot);
    for (const type of [SKIRMISH, ASSAULT]) {
      const res = await accept(pilot, assaultOffer(pilot, { type }));
      assert.equal(res.statusCode, 409, res.body);
      assert.equal(json(res).code, 'mission_limit_reached');
      assert.equal(json(res).limit, 1);
    }
    assert.equal((await held(pilot)).limits[ASSAULT], 0);
  });

  test('a won run pays the offer with a bounty\'s captain XP and uses the Gunner', async () => {
    const pilot = await assaultPilot();
    const gunner = await addCrew(pilot, { crewClass: 'GUNNER' });
    const offer = assaultOffer(pilot);
    const opinions = json(await call(pilot, 'POST', '/game/missions/crew-opinions', { offers: [offer] }));
    assert.ok(opinions.missions[0].crew[0].reasons.some((reason) => reason.code === 'SKILLS_USED'));
    const active = await acceptOk(pilot, offer);

    // No speed bonus: one credit over the offer is refused.
    const over = await complete(pilot, signedClaim(pilot, active, { rewardCredits: 3001 }));
    assert.equal(over.statusCode, 400, over.body);

    const res = await complete(pilot, signedClaim(pilot, active));
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.equal(body.payout, 3000);
    assert.equal(body.reputation_change, 50);
    assert.equal(body.xpGained, 270); // 150 + 60 x 2
    assert.equal(body.crew_morale.find((member) => member.crewId === gunner.id).utilized, true);
    assert.equal((await completedRow(pilot)).withdrawnAfterWave, 0);
    assert.deepEqual(await ledgerReasons(pilot), { credits: ['MISSION'], reputation: ['MISSION_COMPLETED'] });
  });

  test('a withdrawal pays and applies what the engine signed, and the history says so', async () => {
    const pilot = await assaultPilot(450);
    const active = await acceptOk(pilot, assaultOffer(pilot, { type: ASSAULT, required_standing_score: 450 }));
    const part = { rewardCredits: 1200, reputationChange: 20, withdrawnAfterWave: 1 };

    // More than the offer is refused, and a claim stripped of its wave does not verify.
    const over = await complete(pilot, signedClaim(pilot, active, { ...part, rewardCredits: 3001 }));
    assert.equal(over.statusCode, 400, over.body);
    const stripped = await complete(pilot, { ...signedClaim(pilot, active, part), withdrawnAfterWave: 0 });
    assert.equal(stripped.statusCode, 403, stripped.body);

    const res = await complete(pilot, signedClaim(pilot, active, part));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).payout, 1200);
    assert.equal(json(res).reputation_change, 20);
    assert.equal(json(res).standings.alpha, 470);
    assert.equal((await completedRow(pilot)).withdrawnAfterWave, 1);
    assert.deepEqual(await ledgerReasons(pilot), { credits: ['MISSION_WITHDRAWN'], reputation: ['MISSION_WITHDRAWN'] });
  });

  test('no other type accepts a withdrawal', async () => {
    const pilot = await newPilot();
    const offer = signedOffer(pilot);
    const active = await acceptOk(pilot, offer);
    const res = await complete(pilot, signedClaim(pilot, active, { withdrawnAfterWave: 1 }));
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(json(res).error, 'Only an assault mission can be withdrawn from.');
  });

  test('abandoning costs what abandoning a bounty does', async () => {
    const pilot = await assaultPilot();
    const active = await acceptOk(pilot);
    const res = await call(pilot, 'POST', '/game/missions/abandon', { missionId: active.mission_id });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).reputation_change, -8);
    assert.equal(json(res).standings.alpha, 142);
  });
});
