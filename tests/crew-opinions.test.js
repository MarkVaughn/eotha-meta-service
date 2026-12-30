// POST /game/missions/crew-opinions: what the crew aboard think of offered missions, with the morale each would move.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { addCrew, app, call, closeApp, giveSkills, json, newPilot, receiptAtOrigin, rtseKey, signedOffer } from './helpers.js';
import { expectConforms } from './schema-conformance.js';
import { canonicalClaimPayload } from '../src/lib/mission-claim.js';
import { missionOfferVersion } from '../src/lib/mission-offer.js';

before(async () => { await app.ready(); });
after(closeApp);

const PATH = '/game/missions/crew-opinions';
const [GOOD_NATURED, PLAIN, LOYALIST, BY_THE_BOOK] = ['Q01', 'Q08', 'Q16', 'Q19'];

// A two-passenger passage for no loyalty faction: it moves nobody's partisan morale.
const passage = (pilot, overrides = {}) => signedOffer(pilot, overrides);
const covert = (pilot, overrides = {}) => signedOffer(pilot, {
  type: 'MISSION_TYPE_RESEARCH', required_berths: 0, visibility: 'MISSION_VISIBILITY_COVERT', archetype: 'MISSION_ARCHETYPE_SABOTEUR_INSERTION',
  faction_id: 'beta', reputation_change: 20, opposed_faction_id: 'alpha', opposed_reputation_change: -15,
  clandestine_bonus_credits: 0, carries_contraband_or_operative: true, ...overrides
});
const crewMember = (pilot, crewClass, overrides = {}) => addCrew(pilot, { crewClass, quirkId: PLAIN, morale: 75, ...overrides });
const row = (id) => app.prisma.crewMember.findUnique({ where: { id } });

async function opinions(pilot, offers) {
  const res = await call(pilot, 'POST', PATH, { offers });
  assert.equal(res.statusCode, 200, res.body);
  await expectConforms(res, 'POST', PATH);
  return json(res).missions;
}
/** What `member` thinks of `offer`, as `[opinion, expected_morale_change, [[code, morale_change], ...]]`. */
const read = (mission, member) => {
  const found = mission.crew.find((entry) => entry.crew_id === member.id);
  assert.equal(found.crew_class, member.crewClass);
  return [found.opinion, found.expected_morale_change, found.reasons.map((r) => [r.code, r.morale_change])];
};
const thinks = async (pilot, offer, member) => read((await opinions(pilot, [offer]))[0], member);

describe('the reasons and opinions', () => {
  test('a used member likes it, one idle past the grace is bored, one within it is neutral', async () => {
    const pilot = await newPilot('Opinion');
    const used = await crewMember(pilot, 'PILOT');
    const past = await crewMember(pilot, 'GUNNER', { unutilizedStreak: 2 });
    const within = await crewMember(pilot, 'COMMS_OFFICER', { unutilizedStreak: 1 });
    const [mission] = await opinions(pilot, [passage(pilot)]);
    assert.deepEqual(read(mission, used), ['LIKES', 4, [['SKILLS_USED', 4]]]);
    assert.deepEqual(read(mission, past), ['BORED', -6, [['IDLE', -6]]]);
    assert.deepEqual(read(mission, within), ['NEUTRAL', 0, []]);
  });

  test('a By-the-Book Comms Officer on a covert mission both loses and gains: both reasons and the total', async () => {
    const pilot = await newPilot('Opinion');
    const comms = await crewMember(pilot, 'COMMS_OFFICER', { quirkId: BY_THE_BOOK });
    assert.deepEqual(await thinks(pilot, covert(pilot), comms), ['MIXED', -4, [['COVERT_WORK', -8], ['SKILLS_USED', 4]]]);
    assert.deepEqual(await thinks(pilot, passage(pilot), comms), ['NEUTRAL', 0, []]);
  });

  test('losses alone are disliked, IDLE among them or not', async () => {
    const pilot = await newPilot('Opinion');
    const fresh = await crewMember(pilot, 'QUARTERMASTER', { quirkId: BY_THE_BOOK });
    const idle = await crewMember(pilot, 'GUNNER', { quirkId: BY_THE_BOOK, unutilizedStreak: 2 });
    const [mission] = await opinions(pilot, [covert(pilot)]);
    assert.deepEqual(read(mission, fresh), ['DISLIKES', -8, [['COVERT_WORK', -8]]]);
    assert.deepEqual(read(mission, idle), ['DISLIKES', -14, [['COVERT_WORK', -8], ['IDLE', -6]]]);
  });

  test('a Loyalist likes a mission for the home faction and dislikes a covert one against it', async () => {
    const pilot = await newPilot('Opinion');
    const loyalist = await crewMember(pilot, 'PILOT', { quirkId: LOYALIST, homeFactionId: 'alpha' });
    assert.deepEqual(await thinks(pilot, passage(pilot, { faction_id: 'alpha' }), loyalist), ['LIKES', 6, [['HOME_FACTION', 6]]]);
    assert.deepEqual(await thinks(pilot, covert(pilot), loyalist), ['DISLIKES', -12, [['AGAINST_HOME_FACTION', -12]]]);
  });

  test('the standing a mission moves counts by the member\'s loyalty, halved for a covert one', async () => {
    const pilot = await newPilot('Opinion');
    const devoted = await crewMember(pilot, 'SCIENCE', { loyaltyAlpha: 100 });
    const hostile = await crewMember(pilot, 'GUNNER', { loyaltyAlpha: 0, unutilizedStreak: 2 });
    const gain = passage(pilot, { faction_id: 'alpha', reputation_change: 20 });
    const loss = passage(pilot, { faction_id: 'alpha', reputation_change: -5 });
    const hidden = covert(pilot, { faction_id: 'alpha', opposed_faction_id: 'beta' });
    const [gained, lost, halved] = await opinions(pilot, [gain, loss, hidden]);
    assert.deepEqual(read(gained, devoted), ['LIKES', 6, [['FACTION_STANDING', 6]]]);
    assert.deepEqual(read(gained, hostile), ['DISLIKES', -12, [['IDLE', -6], ['FACTION_STANDING', -6]]]);
    assert.deepEqual(read(lost, devoted), ['DISLIKES', -9, [['FACTION_STANDING', -9]]]);
    assert.deepEqual(read(lost, hostile), ['MIXED', 3, [['IDLE', -6], ['FACTION_STANDING', 9]]]);
    // SCIENCE is used on a research mission.
    assert.deepEqual(read(halved, devoted), ['LIKES', 7, [['SKILLS_USED', 4], ['FACTION_STANDING', 3]]]);
  });

  test('amounts are after the quirk and the captain\'s traits, and before the 0 to 100 limit', async () => {
    const pilot = await newPilot('Opinion');
    await giveSkills(pilot, ['C2_SHORE_CONTACTS']);
    const cheerful = await crewMember(pilot, 'PILOT', { quirkId: GOOD_NATURED, morale: 100 });
    const low = await crewMember(pilot, 'COMMS_OFFICER', { quirkId: BY_THE_BOOK, unutilizedStreak: 2, morale: 1 });
    const [overt, hidden] = await opinions(pilot, [passage(pilot), covert(pilot)]);
    assert.deepEqual(read(overt, cheerful), ['LIKES', 5, [['SKILLS_USED', 5]]]);
    // 6 idle and 8 covert, each x0.75.
    assert.deepEqual(read(overt, low), ['BORED', -5, [['IDLE', -5]]]);
    assert.deepEqual(read(hidden, low), ['DISLIKES', -6, [['COVERT_WORK', -6]]]);
    const without = (mission, member) => mission.crew.find((entry) => entry.crew_id === member.id).moraleLossWithoutShoreContacts;
    assert.deepEqual([without(overt, cheerful), without(overt, low), without(hidden, low)], [undefined, 6, 8]);
  });
});

describe('a loss that makes a member resign', () => {
  test('a covert acceptance that takes them to 0 lists no later gain', async () => {
    const pilot = await newPilot('Resigns');
    const comms = await crewMember(pilot, 'COMMS_OFFICER', { quirkId: BY_THE_BOOK, morale: 5 });
    assert.deepEqual(await thinks(pilot, covert(pilot), comms), ['DISLIKES', -8, [['COVERT_WORK', -8]]]);
  });

  test('idling to 0 lists no later standing gain', async () => {
    const pilot = await newPilot('Resigns');
    const hostile = await crewMember(pilot, 'GUNNER', { loyaltyAlpha: 0, unutilizedStreak: 2, morale: 4 });
    const loss = passage(pilot, { faction_id: 'alpha', reputation_change: -5 });
    assert.deepEqual(await thinks(pilot, loss, hostile), ['BORED', -6, [['IDLE', -6]]]);
  });
});

describe('who is listed, and the request', () => {
  test('standby, detained and resigned members are left out', async () => {
    const pilot = await newPilot('Aboard');
    const working = await crewMember(pilot, 'PILOT');
    await crewMember(pilot, 'CHEF', { status: 'STANDBY', spaceshipId: null });
    await crewMember(pilot, 'DOCTOR', { detainedUntil: new Date(Date.now() + 3_600_000) });
    await crewMember(pilot, 'SCIENCE', { morale: 0 });
    const [mission] = await opinions(pilot, [passage(pilot)]);
    assert.deepEqual(mission.crew.map((entry) => entry.crew_id), [working.id]);
  });

  test('an empty crew answers every offer, in order, with no one', async () => {
    const pilot = await newPilot('Aboard');
    const offers = Array.from({ length: 32 }, () => passage(pilot));
    assert.deepEqual(await opinions(pilot, offers), offers.map((offer) => ({ mission_id: offer.mission_id, crew: [] })));
  });

  test('signatures are not checked and nothing changes', async () => {
    const pilot = await newPilot('Aboard');
    const member = await crewMember(pilot, 'QUARTERMASTER', { quirkId: BY_THE_BOOK, unutilizedStreak: 2 });
    const forged = signedOffer(randomUUID(), { visibility: 'MISSION_VISIBILITY_COVERT' }, generateKeyPairSync('ed25519').privateKey);
    await opinions(pilot, [forged]);
    assert.deepEqual(await row(member.id), member);
    assert.equal((await app.prisma.playerMission.count({ where: { playerId: pilot.id } })), 0);
  });

  test('takes 1 to 32 offers from a signed-in pilot', async () => {
    const pilot = await newPilot('Aboard');
    for (const count of [0, 33]) {
      const res = await call(pilot, 'POST', PATH, { offers: Array.from({ length: count }, () => passage(pilot)) });
      assert.equal(res.statusCode, 400, String(count));
    }
    assert.equal((await app.inject({ method: 'POST', url: PATH, payload: { offers: [passage(pilot)] } })).statusCode, 401);
  });
});

describe('the expected change and the settlement', () => {
  test('accepting and completing a mission moves each member by exactly the expected change', async () => {
    const pilot = await newPilot('Settled');
    // Loyalties 50 apart: the berth is neither cohesive nor sour, which the opinions leave out.
    const comms = await crewMember(pilot, 'COMMS_OFFICER', { quirkId: BY_THE_BOOK });
    const idle = await crewMember(pilot, 'QUARTERMASTER', { loyaltyAlpha: 100, loyaltyBeta: 0, unutilizedStreak: 2 });
    const offer = covert(pilot);
    const [mission] = await opinions(pilot, [offer]);
    assert.deepEqual(read(mission, comms), ['MIXED', -4, [['COVERT_WORK', -8], ['SKILLS_USED', 4]]]);
    assert.deepEqual(read(mission, idle), ['DISLIKES', -9, [['IDLE', -6], ['FACTION_STANDING', -3]]]);

    // The crew were already credited with this docking, so accepting restores no shore leave.
    const receipt = receiptAtOrigin(pilot, offer);
    await app.prisma.spaceship.updateMany({ where: { playerId: pilot.id }, data: { lastCrewDockedAtMs: BigInt(receipt.dockedAtMs) } });
    const accepted = await call(pilot, 'POST', '/game/missions/accept', { offer, dockedReceipt: receipt });
    assert.equal(accepted.statusCode, 200, accepted.body);
    const { active } = json(accepted);
    const claim = {
      missionId: active.mission_id, playerShipId: pilot.id, destinationStationId: active.offer.destination_station_id,
      acceptedAtMs: active.accepted_at_ms, completedAtMs: active.accepted_at_ms + 1, durationTakenMs: 1,
      rewardCredits: active.offer.reward_credits, reputationChange: active.offer.reputation_change,
      wasDetected: false, exposureScoreMilli: 0, opposedReputationChange: 0, bribePaidCredits: 0
    };
    claim.signature = sign(null, canonicalClaimPayload(claim, false, missionOfferVersion(active.offer)), rtseKey).toString('base64');
    const completed = await call(pilot, 'POST', '/game/missions/complete', { claim });
    assert.equal(completed.statusCode, 200, completed.body);

    for (const member of [comms, idle]) {
      assert.equal((await row(member.id)).morale - member.morale, read(mission, member)[1], member.crewClass);
    }
  });
});
