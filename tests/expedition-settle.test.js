import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { addCrew, app, call, closeApp, giveSkills, credits, dockedReceipt, json, newPilot, rtseKey, setCredits } from './helpers.js';
import { MIN, SITE, SITE_2, SITE_3, SYSTEM, anchorClaim, anchorTeam, artifact, crewManifest, crewRow, nonceHexOf, records, refusals, settle, signedClaim } from './expedition-helpers.js';
import { EXPEDITION_MAX_CREW, EXPEDITION_TRAUMA_DURATION_MS } from '../src/config/expedition.js';
import { CARGO_MAX_LOTS } from '../src/config/cargo.js';
import { canonicalCargoManifestPayload } from '../src/lib/cargo.js';
import { MAX_REWARD_CREDITS } from '../src/config/missions.js';
import { MAX_TOTAL_WAGE_BP, MIN_CREW_WAGE_BP } from '../src/config/crew.js';

before(async () => { await app.ready(); });
after(closeApp);

const captainRow = (pilot) => app.prisma.captain.findUnique({ where: { playerId: pilot.id } });
const ledger = (pilot) => app.prisma.reputationLedger.findMany({ where: { playerId: pilot.id, reason: 'EXPEDITION_SETTLED' } });
const standing = async (pilot, factionId) =>
  (await app.prisma.playerReputation.findUnique({ where: { playerId_factionId: { playerId: pilot.id, factionId } } }))?.standing ?? 0;
const hold = async (pilot) => (await app.prisma.cargoLease.findFirst({ where: { playerId: pilot.id }, orderBy: { generation: 'desc' } }));

describe('POST /game/expeditions/settle', () => {
  test('credits the gross less the away team wage share and applies captain XP, crew XP, morale, trauma and cargo', async () => {
    const p = await newPilot('Anchor');
    const team = await anchorTeam(p);
    const lease = json(await call(p, 'POST', '/game/cargo/lease')).cargo.lease_id;
    await setCredits(p, 1000);
    const xpBefore = (await captainRow(p)).xp;
    const before = Date.now();

    const res = await settle(p, anchorClaim(p, team));
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.equal(body.gross_credits, 8500);
    assert.equal(body.crew_share_credits, 1105); // 8 % + 5 % of 8500
    assert.equal(body.net_credits, 7395);
    assert.equal(body.credits, 1000 + 7395);
    assert.equal(await credits(p), 8395);
    assert.deepEqual(body.crew_payouts.map((entry) => entry.shareCredits).sort((a, b) => a - b), [425, 680]);
    assert.equal(body.xp_awarded, 250);
    assert.equal((await captainRow(p)).xp, xpBefore + 250);
    assert.equal(body.replayed, false);
    assert.ok(body.token);

    const science = await crewRow(team.science);
    assert.equal(science.morale, 89); // 80 + 8, +1 Good-Natured (addCrew's quirk)
    assert.equal(science.seniorityXp, 55);
    assert.equal(science.traumaUntil, null);
    const engineer = await crewRow(team.engineer);
    assert.equal(engineer.morale, 51); // 75 - 25, 1 less for Good-Natured
    assert.equal(engineer.seniorityXp, 20);
    assert.equal(engineer.traumaType, 'RADIATION_BURNS');
    const window = engineer.traumaUntil.getTime() - EXPEDITION_TRAUMA_DURATION_MS;
    assert.ok(window >= before && window <= Date.now(), 'traumaUntil is 45 minutes from the settlement');
    assert.equal(EXPEDITION_TRAUMA_DURATION_MS, 45 * MIN);
    assert.deepEqual(body.crew.map((entry) => entry.morale).sort(), [51, 89]);
    assert.equal(body.crew.find((entry) => entry.crew_id === team.engineer.id).trauma.type, 'RADIATION_BURNS');

    const cargo = await hold(p);
    assert.notEqual(cargo.id, lease, 'the hold with the recovered lot is a new lease');
    assert.equal(cargo.generation, 2);
    assert.deepEqual(app.jwt.verify(body.token).cargo, { lease_id: cargo.id, lots: cargo.lots });
    assert.deepEqual(cargo.lots, [{
      resource_type: 'PRECURSOR_ARTIFACT', units_milli: 3000, grade: 4, purity_bp: 9500,
      origin_system_h3: SYSTEM, origin_faction_id: 'beta', customs_status: 'DOMESTIC_OR_FREE'
    }]);
    assert.deepEqual(body.lots, cargo.lots);

    const [record] = await records(p);
    assert.equal(record.grossCredits, 8500);
    assert.equal(record.crewWageShareCredits, 1105);
    assert.equal(record.netCredits, 7395);
    assert.equal(record.captainXp, 250);
    assert.equal(record.outcomeTier, 3);
    assert.equal(record.missionId, null);
    assert.equal(record.planetId, 'planet-4a');
    assert.equal(body.expedition_id, record.id);
  });

  test('a claim with no lease yet starts the first one', async () => {
    const p = await newPilot('FirstLease');
    const team = await anchorTeam(p);
    assert.equal(await hold(p), null);
    const res = await settle(p, anchorClaim(p, team));
    assert.equal(res.statusCode, 200, res.body);
    const cargo = await hold(p);
    assert.equal(cargo.generation, 1);
    assert.equal(cargo.lots.length, 1);
    assert.deepEqual(app.jwt.verify(json(res).token).cargo, { lease_id: cargo.id, lots: cargo.lots });
  });

  test('the engine session from before the settlement cannot overwrite the recovered cargo', async () => {
    const p = await newPilot('Fenced');
    const team = await anchorTeam(p);
    const leaseId = json(await call(p, 'POST', '/game/cargo/lease')).cargo.lease_id;
    const sessionId = randomUUID();
    // What the session still holds: it never loaded the recovered lot.
    const record = (seq) => {
      const fields = {
        pilotId: p.id, leaseId, sessionId, seq, issuedAtMs: Date.now(),
        lots: [{ resourceType: 'FERRITE', unitsMilli: 1000, grade: 1 }]
      };
      return { ...fields, signature: sign(null, canonicalCargoManifestPayload(fields), rtseKey).toString('base64') };
    };
    assert.equal((await call(p, 'POST', '/game/cargo/manifest', { manifest: record(1) })).statusCode, 200);
    assert.equal((await settle(p, anchorClaim(p, team))).statusCode, 200);
    const settled = await hold(p);
    assert.deepEqual(settled.lots.map((lot) => lot.resource_type), ['FERRITE', 'PRECURSOR_ARTIFACT']);

    const late = await call(p, 'POST', '/game/cargo/manifest', { manifest: record(2) });
    assert.equal(late.statusCode, 409, late.body);
    assert.equal(json(late).code, 'cargo_superseded');
    assert.deepEqual(await hold(p), settled);
  });

  test('a replayed nonce is refused with the first settlement and changes nothing', async () => {
    const p = await newPilot('Replay');
    const team = await anchorTeam(p);
    const claim = anchorClaim(p, team);
    const first = json(await settle(p, claim));
    const afterFirst = await credits(p);
    const xp = (await captainRow(p)).xp;
    const crewAfter = await crewRow(team.science);

    const res = await settle(p, claim);
    assert.equal(res.statusCode, 409);
    const body = json(res);
    assert.equal(body.code, 'away_team_claim_replayed');
    assert.equal(body.replayed, true);
    assert.equal(body.expedition_id, first.expedition_id);
    assert.equal(body.net_credits, first.net_credits);

    assert.equal(await credits(p), afterFirst);
    assert.equal((await captainRow(p)).xp, xp);
    assert.deepEqual(await crewRow(team.science), crewAfter);
    assert.equal((await hold(p)).lots.length, 1);
    assert.equal((await records(p)).length, 1);
  });

  test('a second site is a second expedition', async () => {
    const p = await newPilot('Twice');
    const team = await anchorTeam(p);
    const unhurt = (siteNodeH3) => anchorClaim(p, team, { crewStates: [{ crewId: team.science.id, moraleDelta: 1 }], siteNodeH3 });
    assert.equal((await settle(p, unhurt(SITE))).statusCode, 200);
    assert.equal((await settle(p, unhurt(SITE_2))).statusCode, 200);
    assert.equal((await records(p)).length, 2);
    assert.equal((await hold(p)).lots.length, 2);
  });

  test('refuses a forged signature, another engine key, another pilot and a tampered field, applying nothing', async () => {
    const p = await newPilot('Forged');
    const other = await newPilot('Other');
    const team = await anchorTeam(p);
    const otherTeam = await anchorTeam(other);
    const good = anchorClaim(p, team);
    const forgery = generateKeyPairSync('ed25519').privateKey;
    const attempts = [
      { ...good, signature: Buffer.alloc(64, 1).toString('base64') },
      anchorClaim(p, team, {}, forgery),
      { ...good, rewardCredits: 9_000_000 }, // tampered after signing
      anchorClaim(other, otherTeam) // signed for another pilot
    ];
    for (const claim of attempts) {
      const res = await settle(p, claim);
      assert.equal(res.statusCode, 403, res.body);
      assert.equal(json(res).code, 'away_team_claim_invalid');
    }
    assert.equal(await credits(p), 0);
    assert.equal((await records(p)).length, 0);
    assert.equal((await crewRow(team.engineer)).traumaUntil, null);
  });

  test('refuses a malformed body, a future-dated claim and a missing claim key', async () => {
    const p = await newPilot('Shape');
    const team = await anchorTeam(p);
    assert.equal((await call(p, 'POST', '/game/expeditions/settle', {})).statusCode, 400);
    const { nonce, ...unnonced } = anchorClaim(p, team);
    assert.equal((await settle(p, unnonced)).statusCode, 400);
    assert.equal((await settle(p, { ...anchorClaim(p, team), rewardCredits: 'lots' })).statusCode, 400);
    assert.equal((await settle(p, { ...anchorClaim(p, team), crewStates: [] })).statusCode, 400);
    const future = await settle(p, anchorClaim(p, team, { completedAtMs: Date.now() + 10 * MIN }));
    assert.equal(future.statusCode, 400);
    assert.equal(json(future).code, 'away_team_claim_from_future');
    const unauthenticated = await app.inject({ method: 'POST', url: '/game/expeditions/settle', payload: { claim: anchorClaim(p, team) } });
    assert.equal(unauthenticated.statusCode, 401);
    assert.equal((await records(p)).length, 0);
  });

  test('crew take at most MAX_TOTAL_WAGE_BP of the gross, each scaled down in proportion', async () => {
    const p = await newPilot('Cap');
    const crew = [];
    for (const crewClass of ['PILOT', 'NAVIGATOR', 'SCIENCE', 'ENGINEER']) {
      crew.push(await addCrew(p, { crewClass, wageShareBp: 2000 })); // 8000 bp in all
    }
    const res = json(await settle(p, signedClaim(p, crew, { rewardCredits: 10_000, captainXp: 0 })));
    assert.equal(res.crew_share_credits, 10_000 * MAX_TOTAL_WAGE_BP / 10_000);
    assert.equal(res.net_credits, 5000);
    assert.deepEqual(res.crew_payouts.map((entry) => entry.shareCredits), [1250, 1250, 1250, 1250]);
    assert.equal(await credits(p), 5000);
  });

  test('a member below MIN_CREW_WAGE_BP is paid at the floor', async () => {
    const p = await newPilot('Floor');
    const member = await addCrew(p, { crewClass: 'SCIENCE', wageShareBp: 100 });
    const res = json(await settle(p, signedClaim(p, [member], { rewardCredits: 10_000, captainXp: 0 })));
    assert.equal(res.crew_share_credits, 10_000 * MIN_CREW_WAGE_BP / 10_000);
    assert.equal(res.net_credits, 9750);
  });

  test('crew who stayed aboard are not paid and a resigned member is neither paid nor lifted', async () => {
    const p = await newPilot('Stay');
    const away = await addCrew(p, { crewClass: 'SCIENCE', wageShareBp: 1000 });
    const resigned = await addCrew(p, { crewClass: 'ENGINEER', wageShareBp: 1000, morale: 0 });
    await addCrew(p, { crewClass: 'PILOT', wageShareBp: 1000 }); // stayed aboard
    const res = json(await settle(p, signedClaim(p, [], {
      rewardCredits: 10_000,
      captainXp: 0,
      crewStates: [
        { crewId: away.id, moraleDelta: 5, seniorityXpEarned: 7 },
        { crewId: resigned.id, moraleDelta: 30, seniorityXpEarned: 7 }
      ]
    })));
    assert.equal(res.crew_share_credits, 1000);
    assert.equal(res.net_credits, 9000);
    assert.equal((await crewRow(resigned)).morale, 0);
    assert.equal((await crewRow(resigned)).seniorityXp, 7);
    assert.equal((await crewRow(away)).morale, 81);
  });

  test('refuses a claim naming crew who are not active crew of the ship, applying nothing', async () => {
    const p = await newPilot('Gone');
    const other = await newPilot('Neighbour');
    const here = await addCrew(p, { crewClass: 'SCIENCE', wageShareBp: 1000 });
    const standby = await addCrew(p, { crewClass: 'ENGINEER', status: 'STANDBY', spaceshipId: null });
    const theirs = await addCrew(other, { crewClass: 'PILOT' });
    const unknown = randomUUID();
    for (const stranger of [standby.id, theirs.id, unknown]) {
      const res = await settle(p, signedClaim(p, [], {
        crewStates: [{ crewId: here.id, moraleDelta: -10, sufferedTrauma: true, traumaType: 'HYPOTHERMIA' }, { crewId: stranger, moraleDelta: -10 }]
      }));
      assert.equal(res.statusCode, 409, res.body);
      assert.equal(json(res).code, 'away_team_crew_not_aboard');
      assert.deepEqual(json(res).crew_ids, [stranger]);
    }
    assert.equal(await credits(p), 0);
    assert.equal((await captainRow(p)).xp, 0);
    assert.equal((await records(p)).length, 0);
    const member = await crewRow(here);
    assert.equal(member.morale, 75);
    assert.equal(member.traumaUntil, null);
    assert.equal((await crewRow(theirs)).morale, 75);
  });

  test('refuses a claim naming crew still recovering from trauma, applying nothing, and accepts them once it ends', async () => {
    const p = await newPilot('Injured');
    const fit = await addCrew(p, { crewClass: 'SCIENCE' });
    const hurt = await addCrew(p, { crewClass: 'ENGINEER', traumaUntil: new Date(Date.now() + 10 * MIN), traumaType: 'CONCUSSION' });
    const claim = signedClaim(p, [fit, hurt], { rewardCredits: 1000, captainXp: 0 });
    const res = await settle(p, claim);
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(json(res).code, 'away_team_crew_traumatized');
    assert.deepEqual(json(res).crew_ids, [hurt.id]);
    assert.equal(await credits(p), 0);
    assert.equal((await records(p)).length, 0);

    await app.prisma.crewMember.update({ where: { id: hurt.id }, data: { traumaUntil: new Date(Date.now() - MIN) } });
    assert.equal((await settle(p, claim)).statusCode, 200);
    assert.equal(await credits(p) > 0, true);
  });

  test('morale stays within 0..100 and seniority XP is capped', async () => {
    const p = await newPilot('Bounds');
    const high = await addCrew(p, { crewClass: 'SCIENCE', morale: 95 });
    const low = await addCrew(p, { crewClass: 'ENGINEER', morale: 10 });
    await settle(p, signedClaim(p, [], {
      captainXp: 0,
      crewStates: [{ crewId: high.id, moraleDelta: 40 }, { crewId: low.id, moraleDelta: -40 }]
    }));
    assert.equal((await crewRow(high)).morale, 100);
    assert.equal((await crewRow(low)).morale, 0);
  });

  test('the morale change counts as one gain or one loss under the member quirk, and 0 changes nothing', async () => {
    const p = await newPilot('Quirks');
    const cases = [
      // [quirkId, morale before, signed moraleDelta, morale after, morale_band]
      ['Q01', 83, 1, 85, 'INSPIRED'], // Good-Natured: +1 on the gain
      ['Q01', 50, -10, 41, 'DISGRUNTLED'], // Good-Natured: 1 less on the loss
      ['Q02', 60, 8, 68, 'NOMINAL'], // Modest moves no morale
      ['Q01', 60, 0, 60, 'NOMINAL'],
      ['Q01', 0, 30, 0, 'RESIGNED']
    ];
    const crew = [];
    for (const [quirkId, morale] of cases) crew.push(await addCrew(p, { crewClass: 'SCIENCE', quirkId, morale }));
    const res = await settle(p, signedClaim(p, [], {
      captainXp: 0,
      crewStates: cases.map(([, , moraleDelta], i) => ({ crewId: crew[i].id, moraleDelta }))
    }));
    assert.equal(res.statusCode, 200, res.body);
    const effects = new Map(json(res).crew.map((entry) => [entry.crew_id, entry]));
    for (const [i, [, before, , morale, band]] of cases.entries()) {
      const entry = effects.get(crew[i].id);
      assert.deepEqual([entry.morale_before, entry.morale, entry.morale_band], [before, morale, band]);
      assert.equal((await crewRow(crew[i])).morale, morale);
    }
  });

  test('Shore Contacts and Warm Berth soften a morale loss, not a gain', async () => {
    for (const [skills, pilotQuirk, afterLoss] of [
      [['C2_SHORE_CONTACTS'], null, 45], // 20 x 0.75 = 15
      [[], 'PQ_WARM_BERTH', 43] // 20 x 0.85 = 17
    ]) {
      const p = await newPilot('Softened');
      await giveSkills(p, skills, pilotQuirk);
      const hurt = await addCrew(p, { crewClass: 'SCIENCE', quirkId: 'Q02', morale: 60 });
      const glad = await addCrew(p, { crewClass: 'ENGINEER', quirkId: 'Q02', morale: 60 });
      const res = await settle(p, signedClaim(p, [], {
        captainXp: 0,
        crewStates: [{ crewId: hurt.id, moraleDelta: -20 }, { crewId: glad.id, moraleDelta: 20 }]
      }));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal((await crewRow(hurt)).morale, afterLoss);
      assert.equal((await crewRow(glad)).morale, 80);
    }
  });

  test('seniority XP is scaled by the member quirk and Mentor\'s Eye, and 0 stays 0', async () => {
    for (const [pilotQuirk, expected] of [
      [null, { Q03: 115, Q07: 85, Q02: 100 }],
      ['PQ_MENTOR_EYE', { Q03: 132, Q07: 98, Q02: 115 }] // x1.15 on top of the quirk
    ]) {
      const p = await newPilot('Studious');
      await giveSkills(p, [], pilotQuirk);
      const crew = {};
      for (const quirkId of Object.keys(expected)) crew[quirkId] = await addCrew(p, { crewClass: 'SCIENCE', quirkId, seniorityXp: 10 });
      const idle = await addCrew(p, { crewClass: 'ENGINEER', quirkId: 'Q03', seniorityXp: 10 });
      const res = await settle(p, signedClaim(p, [], {
        captainXp: 0,
        crewStates: [
          ...Object.values(crew).map((member) => ({ crewId: member.id, seniorityXpEarned: 100 })),
          { crewId: idle.id, seniorityXpEarned: 0 }
        ]
      }));
      assert.equal(res.statusCode, 200, res.body);
      const effects = new Map(json(res).crew.map((entry) => [entry.crew_id, entry]));
      for (const [quirkId, gain] of Object.entries(expected)) {
        const entry = effects.get(crew[quirkId].id);
        assert.deepEqual([entry.seniority_xp_earned, entry.seniority_xp], [gain, 10 + gain], quirkId);
        assert.equal((await crewRow(crew[quirkId])).seniorityXp, 10 + gain, quirkId);
      }
      assert.equal(effects.get(idle.id).seniority_xp_earned, 0);
      assert.equal((await crewRow(idle)).seniorityXp, 10);
    }
  });

  test('a Loyalist earns its home bonus on an expedition for a mission of its faction, but no mission morale', async () => {
    for (const [missionId, homeFactionId, gain] of [
      ['mission-home', 'alpha', 140],
      ['mission-home', 'gamma', 100], // the faction the mission works against
      ['', 'alpha', 100] // no mission
    ]) {
      const p = await newPilot('Loyal');
      await app.prisma.playerMission.create({
        data: {
          playerId: p.id,
          missionId: 'mission-home',
          originStationId: randomUUID(),
          offer: { mission_id: 'mission-home', faction_id: 'alpha', opposed_faction_id: 'gamma' }
        }
      });
      const member = await addCrew(p, { crewClass: 'SCIENCE', quirkId: 'Q16', homeFactionId, morale: 60 });
      const res = await settle(p, signedClaim(p, [], {
        missionId,
        captainXp: 0,
        crewStates: [{ crewId: member.id, seniorityXpEarned: 100 }]
      }));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(json(res).crew[0].seniority_xp_earned, gain);
      assert.equal((await crewRow(member)).morale, 60);
    }
  });

  test('a mission expedition moves the sponsor and the rival through the reputation ledger', async () => {
    const p = await newPilot('Mission');
    const team = await anchorTeam(p);
    await app.prisma.playerMission.create({
      data: {
        playerId: p.id,
        missionId: 'mission-1',
        originStationId: randomUUID(),
        offer: { mission_id: 'mission-1', faction_id: 'alpha', opposed_faction_id: 'gamma' }
      }
    });
    await app.prisma.playerReputation.create({ data: { playerId: p.id, factionId: 'gamma', standing: 40 } });
    const res = json(await settle(p, anchorClaim(p, team, { missionId: 'mission-1', sponsorReputationDelta: 15, rivalReputationDelta: -10 })));
    assert.equal(res.reputation.sponsor_faction_id, 'alpha');
    assert.equal(res.reputation.rival_faction_id, 'gamma');
    assert.equal(await standing(p, 'alpha'), 15);
    assert.equal(await standing(p, 'gamma'), 30);
    assert.equal(res.reputation.standings.alpha, 15);
    const [entry] = await ledger(p);
    assert.equal(entry.missionId, 'mission-1');
    assert.equal(entry.factionId, 'alpha');
    assert.equal(entry.factionDelta, 15);
    assert.equal(entry.gammaDelta, -10);
    const [record] = await records(p);
    assert.equal(record.missionId, 'mission-1');
    assert.equal(record.sponsorRepChange, 15);
    assert.equal(record.rivalRepChange, -10);
    // The mission itself is still held: it is completed by its own claim, not by the expedition.
    assert.ok(await app.prisma.playerMission.findUnique({ where: { playerId_missionId: { playerId: p.id, missionId: 'mission-1' } } }));
  });

  test('C4 Faction Envoy raises an overt mission\'s gain and cuts the rival\'s loss, but raises no covert gain', async () => {
    for (const [skills, visibility, sponsor, rival] of [
      [[], 'MISSION_VISIBILITY_OVERT', 16, -10],
      [['C4_FACTION_ENVOY'], 'MISSION_VISIBILITY_OVERT', 20, -8],
      [['C4_FACTION_ENVOY'], 'MISSION_VISIBILITY_COVERT', 16, -8]
    ]) {
      const p = await newPilot('Envoy');
      const team = await anchorTeam(p);
      await giveSkills(p, skills);
      await app.prisma.playerMission.create({
        data: {
          playerId: p.id,
          missionId: 'mission-envoy',
          originStationId: randomUUID(),
          offer: { mission_id: 'mission-envoy', faction_id: 'alpha', opposed_faction_id: 'gamma', visibility }
        }
      });
      const res = await settle(p, anchorClaim(p, team, { missionId: 'mission-envoy', sponsorReputationDelta: 16, rivalReputationDelta: -10 }));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(await standing(p, 'alpha'), sponsor);
      assert.equal(await standing(p, 'gamma'), rival);
      assert.equal(json(res).reputation.standings.alpha, sponsor);
      const [record] = await records(p);
      assert.deepEqual([record.sponsorRepChange, record.rivalRepChange], [sponsor, rival]);
    }
  });

  test('a free-roam expedition names no faction, so its reputation deltas move no standing', async () => {
    const p = await newPilot('Roam');
    const team = await anchorTeam(p);
    const res = json(await settle(p, anchorClaim(p, team, { sponsorReputationDelta: 15, rivalReputationDelta: -10 })));
    assert.equal(res.reputation, null);
    assert.equal(await standing(p, 'alpha'), 0);
    assert.equal((await ledger(p)).length, 0);
    assert.equal((await records(p)).length, 1);
  });

  test('an expedition for a mission tied to no faction names no faction and records no sponsor change', async () => {
    const p = await newPilot('Unsponsored');
    const team = await anchorTeam(p);
    await app.prisma.playerMission.create({
      data: {
        playerId: p.id,
        missionId: 'mission-low',
        originStationId: randomUUID(),
        offer: { mission_id: 'mission-low', faction_id: 'faction-low' }
      }
    });
    const res = json(await settle(p, anchorClaim(p, team, { missionId: 'mission-low', sponsorReputationDelta: 5 })));
    assert.equal(res.reputation, null);
    assert.equal(await standing(p, 'faction-low'), 0);
    assert.equal((await ledger(p)).length, 0);
    const [record] = await records(p);
    assert.equal(record.missionId, 'mission-low');
    assert.equal(record.sponsorRepChange, 0);
  });

  test('a balance that would overflow refuses the claim whole, so it can be redeemed later', async () => {
    const p = await newPilot('Overflow');
    const team = await anchorTeam(p);
    const claim = anchorClaim(p, team);
    await setCredits(p, MAX_REWARD_CREDITS - 100);
    const res = await settle(p, claim);
    assert.equal(res.statusCode, 409);
    assert.equal(json(res).code, 'credit_overflow');
    assert.equal(await credits(p), MAX_REWARD_CREDITS - 100);
    assert.equal((await records(p)).length, 0);
    assert.equal((await crewRow(team.engineer)).traumaUntil, null);
    assert.equal((await captainRow(p)).xp, 0);
    assert.equal(await hold(p), null);

    await setCredits(p, 0);
    assert.equal((await settle(p, claim)).statusCode, 200);
  });

  test('a hold with no room for the recovered lots refuses the claim whole', async () => {
    const p = await newPilot('Full');
    const team = await anchorTeam(p);
    const lease = json(await call(p, 'POST', '/game/cargo/lease')).cargo.lease_id;
    const lots = Array.from({ length: CARGO_MAX_LOTS }, () => ({ resource_type: 'FERRITE', units_milli: 1000, grade: 1, purity_bp: 0 }));
    await app.prisma.cargoLease.update({ where: { id: lease }, data: { lots } });
    const claim = anchorClaim(p, team);
    const res = await settle(p, claim);
    assert.equal(res.statusCode, 409);
    assert.equal(json(res).code, 'cargo_hold_full');
    assert.equal(await credits(p), 0);
    assert.equal((await records(p)).length, 0);

    await app.prisma.cargoLease.update({ where: { id: lease }, data: { lots: lots.slice(1) } });
    assert.equal((await settle(p, claim)).statusCode, 200);
    assert.equal((await hold(p)).lots.length, CARGO_MAX_LOTS);
  });

  test('an aborted expedition with no reward or lots only moves the crew', async () => {
    const p = await newPilot('Aborted');
    const member = await addCrew(p, { crewClass: 'SCIENCE' });
    const res = json(await settle(p, signedClaim(p, [], {
      outcomeTier: 4,
      rewardCredits: 0,
      captainXp: 0,
      crewStates: [{ crewId: member.id, moraleDelta: -5 }]
    })));
    assert.equal(res.net_credits, 0);
    assert.equal(res.xp_awarded, 0);
    // No cargo, so no new lease: the connected engine session is not fenced out.
    assert.equal(await hold(p), null);
    assert.equal(app.jwt.verify(res.token).cargo, undefined);
    assert.equal((await crewRow(member)).morale, 71);
    assert.equal(await hold(p), null);
  });
});

// Graded outcomes (eotha-contracts 1.22.0) change no field of the claim: the engine scales the totals with the roll, the
// crew's experience and their luck, and signs them where the fixed rewards used to be.
describe('graded outcomes settle through the same claim', () => {
  test('a failed expedition that salvaged credits on a near miss is paid, less the wage share', async () => {
    const p = await newPilot('Salvage');
    const team = await anchorTeam(p);
    const res = await settle(p, anchorClaim(p, team, { outcomeTier: 4, rewardCredits: 2125, captainXp: 0, recoveredLots: [] }));
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.equal(body.outcome_tier, 4);
    assert.equal(body.gross_credits, 2125); // 25 % of the 8500 the choice would have paid
    assert.equal(body.crew_share_credits, 276); // floor(8 %) + floor(5 %) of 2125
    assert.equal(body.net_credits, 1849);
    assert.equal(await credits(p), 1849);
    assert.equal(body.xp_awarded, 0);
    assert.equal(body.recorded, true);
    const [record] = await records(p);
    assert.equal(record.outcomeTier, 4);
    assert.equal(record.grossCredits, 2125);
    // The failure still costs the crew what the engine signed.
    assert.equal((await crewRow(team.engineer)).traumaType, 'RADIATION_BURNS');
  });

  test('a critical success pays the scaled credits and XP and stows the larger, purer haul at its grade', async () => {
    const p = await newPilot('Critical');
    const team = await anchorTeam(p);
    const xpBefore = (await captainRow(p)).xp;
    const haul = { ...artifact, unitsMilli: 3600, purityBp: 10_000 }; // +20 % volume, purity raised to the cap, grade unchanged
    const res = await settle(p, anchorClaim(p, team, {
      outcomeTier: 1,
      rewardCredits: 20_478,
      captainXp: 546,
      crewStates: [{ crewId: team.science.id, moraleDelta: 12, seniorityXpEarned: 90 }, { crewId: team.engineer.id, moraleDelta: 6, seniorityXpEarned: 40 }],
      recoveredLots: [haul]
    }));
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.equal(body.gross_credits, 20_478);
    assert.equal(body.crew_share_credits, 1638 + 1023); // floor(8 %) + floor(5 %)
    assert.equal(body.net_credits, 20_478 - 2661);
    assert.equal(body.xp_awarded, 546);
    assert.equal((await captainRow(p)).xp, xpBefore + 546);
    assert.deepEqual(body.lots, [{
      resource_type: 'PRECURSOR_ARTIFACT', units_milli: 3600, grade: 4, purity_bp: 10_000,
      origin_system_h3: SYSTEM, origin_faction_id: 'beta', customs_status: 'DOMESTIC_OR_FREE'
    }]);
    assert.equal((await crewRow(team.science)).seniorityXp, 100);
    assert.equal((await crewRow(team.engineer)).traumaUntil, null);
  });

  test('a graded total up to the credit cap settles', async () => {
    const p = await newPilot('Ceiling');
    const res = await settle(p, signedClaim(p, [await addCrew(p, { crewClass: 'SCIENCE', wageShareBp: 1000 })], {
      rewardCredits: MAX_REWARD_CREDITS, captainXp: 0
    }));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).gross_credits, MAX_REWARD_CREDITS);
    assert.equal(await credits(p), json(res).net_credits);
  });
});

describe('which claims are recorded as an expedition result', () => {
  const lastNonceHex = async (pilot) => {
    const res = await crewManifest(pilot);
    assert.equal(res.statusCode, 200, res.body);
    return Buffer.from(json(res).manifest.last_claim_nonce, 'base64').toString('hex');
  };
  // Far enough back that a crew manifest may follow the result at once.
  const ended = () => ({ completedAtMs: Date.now() - 2 * MIN });

  test('an authentic claim that can never be settled is recorded once and applies nothing', async () => {
    const p = await newPilot('ForGood');
    const team = await anchorTeam(p);
    const cases = [
      [{ rewardCredits: MAX_REWARD_CREDITS + 1 }, /rewardCredits/],
      [{ outcomeTier: 0 }, /outcomeTier/],
      [{ recoveredLots: [{ ...artifact, grade: 6 }] }, /grade/],
      [{ crewStates: Array.from({ length: EXPEDITION_MAX_CREW + 1 }, () => ({ crewId: randomUUID() })) }, /crewStates/]
    ];
    for (const [overrides, problem] of cases) {
      const claim = anchorClaim(p, team, { ...ended(), ...overrides });
      const res = await settle(p, claim);
      assert.equal(res.statusCode, 409, res.body);
      const body = json(res);
      assert.equal(body.code, 'away_team_claim_unsettleable');
      assert.match(body.problem, problem);
      assert.equal(body.recorded, true);
      assert.equal(body.replayed, false);
      assert.equal(await lastNonceHex(p), nonceHexOf(claim));

      // A repeat is answered with the first refusal and records nothing more.
      const again = json(await settle(p, claim));
      assert.equal(again.code, 'away_team_claim_unsettleable');
      assert.equal(again.replayed, true);
      assert.equal(again.recorded_at, body.recorded_at);
    }
    const stored = await refusals(p);
    assert.equal(stored.length, cases.length);
    assert.ok(stored.every((row) => row.problem.length > 0));
    assert.equal((await records(p)).length, 0);
    assert.equal(await credits(p), 0);
    assert.equal((await captainRow(p)).xp, 0);
    assert.equal(await hold(p), null);
    const engineer = await crewRow(team.engineer);
    assert.equal(engineer.morale, 75);
    assert.equal(engineer.traumaUntil, null);
  });

  test('a copy of a real claim that is forged, tampered or respelled records nothing, and the real claim still settles', async () => {
    const p = await newPilot('HeldBack');
    const other = await newPilot('Stranger');
    const team = await anchorTeam(p);
    const real = anchorClaim(p, team, ended());
    const copies = [
      // The client keeps the real claim and submits a corrupted copy, hoping its nonce is recorded without its trauma.
      [{ ...real, signature: Buffer.alloc(64, 1).toString('base64') }, 403],
      [anchorClaim(p, team, { nonce: real.nonce, completedAtMs: real.completedAtMs }, generateKeyPairSync('ed25519').privateKey), 403],
      // A signed field pushed out of bounds after signing is a tampered claim, not an authentic one refused for good.
      [{ ...real, rewardCredits: MAX_REWARD_CREDITS + 1 }, 403],
      [{ ...real, outcomeTier: 9 }, 400],
      [{ ...real, crewStates: [] }, 400],
      // A value the signed layout would round is not the value the engine signed.
      [{ ...real, rewardCredits: 8500.5 }, 400],
      [{ ...real, crewStates: real.crewStates.map((state) => ({ ...state, sufferedTrauma: 'yes' })) }, 400]
    ];
    for (const [copy, status] of copies) {
      const res = await settle(p, copy);
      assert.equal(res.statusCode, status, res.body);
      assert.notEqual(json(res).code, 'away_team_claim_unsettleable');
    }
    // Another pilot relaying it changes nothing for either pilot.
    assert.equal((await settle(other, real)).statusCode, 403);
    assert.equal((await refusals(p)).length, 0);
    assert.equal((await refusals(other)).length, 0);
    assert.equal((await records(p)).length, 0);
    assert.equal(await lastNonceHex(p), '');
    assert.equal((await crewRow(team.engineer)).traumaUntil, null);

    // Fields the engine does not sign decide nothing: junk in them neither refuses the claim nor records it as refused.
    const decorated = {
      ...real,
      crewStates: real.crewStates.map((state) => ({ ...state, classId: 'X'.repeat(500), rankId: 'LEGEND' })),
      note: 'not part of the claim'
    };
    const res = await settle(p, decorated);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).recorded, true);
    assert.equal((await crewRow(team.engineer)).traumaType, 'RADIATION_BURNS');
    assert.equal((await refusals(p)).length, 0);
    assert.equal(await lastNonceHex(p), nonceHexOf(real));
  });

  test('a refusal that is transient or that the client can induce records nothing and leaves the claim redeemable', async () => {
    const p = await newPilot('Induced');
    const team = await anchorTeam(p);
    const claim = anchorClaim(p, team, ended());
    const refusedAs = async (code, status = 409) => {
      const res = await settle(p, claim);
      assert.equal(res.statusCode, status, res.body);
      assert.equal(json(res).code, code);
      assert.equal(json(res).recorded, false);
      assert.equal((await records(p)).length, 0);
      assert.equal((await refusals(p)).length, 0);
      assert.equal(await lastNonceHex(p), '');
    };

    // The hurt engineer is stood down before the claim is relayed: the trauma is not shed that way.
    const ship = await app.prisma.spaceship.findFirst({ where: { playerId: p.id, active: true } });
    await app.prisma.crewMember.update({ where: { id: team.engineer.id }, data: { status: 'STANDBY', spaceshipId: null } });
    await refusedAs('away_team_crew_not_aboard');
    await app.prisma.crewMember.update({ where: { id: team.engineer.id }, data: { status: 'ACTIVE', spaceshipId: ship.id } });

    await app.prisma.crewMember.update({ where: { id: team.science.id }, data: { traumaUntil: new Date(Date.now() + 10 * MIN), traumaType: 'CONCUSSION' } });
    await refusedAs('away_team_crew_traumatized');
    await app.prisma.crewMember.update({ where: { id: team.science.id }, data: { traumaUntil: null, traumaType: null } });

    const lease = json(await call(p, 'POST', '/game/cargo/lease')).cargo.lease_id;
    const full = Array.from({ length: CARGO_MAX_LOTS }, () => ({ resource_type: 'FERRITE', units_milli: 1000, grade: 1, purity_bp: 0 }));
    await app.prisma.cargoLease.update({ where: { id: lease }, data: { lots: full } });
    await refusedAs('cargo_hold_full');
    await app.prisma.cargoLease.update({ where: { id: lease }, data: { lots: [] } });

    await setCredits(p, MAX_REWARD_CREDITS);
    await refusedAs('credit_overflow');
    await setCredits(p, 0);

    // A claim dated ahead of this clock may only be early.
    const early = await settle(p, anchorClaim(p, team, { completedAtMs: Date.now() + 10 * MIN }));
    assert.equal(early.statusCode, 400);
    assert.equal(json(early).code, 'away_team_claim_from_future');
    assert.equal(json(early).recorded, false);
    // Even one that could never be settled anyway: its end time is not one to record.
    const earlyAndBad = await settle(p, anchorClaim(p, team, { completedAtMs: Date.now() + 10 * MIN, outcomeTier: 0 }));
    assert.equal(earlyAndBad.statusCode, 400);
    assert.equal(json(earlyAndBad).code, 'away_team_claim_from_future');
    assert.equal((await refusals(p)).length, 0);

    // With every obstacle gone the same claim settles, trauma included.
    const res = await settle(p, claim);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await crewRow(team.engineer)).traumaType, 'RADIATION_BURNS');
    assert.equal(await lastNonceHex(p), nonceHexOf(claim));
  });

  test('a nonce recorded as refused for good is consumed: it is never settled later', async () => {
    const p = await newPilot('Consumed');
    const team = await anchorTeam(p);
    const claim = anchorClaim(p, team, ended());
    await app.prisma.expeditionRefusal.create({
      data: { playerId: p.id, nonceHex: nonceHexOf(claim), completedAt: new Date(claim.completedAtMs), problem: 'rewardCredits is above the credit cap' }
    });
    const res = await settle(p, claim);
    assert.equal(res.statusCode, 409, res.body);
    const body = json(res);
    assert.equal(body.code, 'away_team_claim_unsettleable');
    assert.equal(body.replayed, true);
    assert.equal(body.recorded, true);
    assert.equal(await credits(p), 0);
    assert.equal((await records(p)).length, 0);
    assert.equal((await crewRow(team.engineer)).traumaUntil, null);
  });

  test('a settled claim and its replay both say the result is recorded', async () => {
    const p = await newPilot('Recorded');
    const team = await anchorTeam(p);
    const claim = anchorClaim(p, team, ended());
    assert.equal(json(await settle(p, claim)).recorded, true);
    const replay = json(await settle(p, claim));
    assert.equal(replay.code, 'away_team_claim_replayed');
    assert.equal(replay.recorded, true);
    assert.equal(replay.replayed, true);
  });
});

describe('a site is landed once per pilot', () => {
  // Far enough back that a crew manifest may follow the result at once.
  const endedAgo = (ms) => ({ completedAtMs: Date.now() - ms });

  test('a second claim for the site is refused for good, applies nothing and becomes the last result', async () => {
    const p = await newPilot('Again');
    const team = await anchorTeam(p);
    const first = anchorClaim(p, team, endedAgo(10 * MIN));
    assert.equal((await settle(p, first)).statusCode, 200);
    const paid = await credits(p);
    const xp = (await captainRow(p)).xp;
    const science = await crewRow(team.science);
    const cargo = await hold(p);

    // The unhurt scientist goes down again: a new nonce, a mission and another tier change nothing.
    const second = signedClaim(p, [], {
      ...endedAgo(2 * MIN),
      missionId: 'mission-1',
      outcomeTier: 1,
      crewStates: [{ crewId: team.science.id, moraleDelta: -20, seniorityXpEarned: 45, sufferedTrauma: true, traumaType: 'CONCUSSION' }],
      recoveredLots: [artifact]
    });
    const res = await settle(p, second);
    assert.equal(res.statusCode, 409, res.body);
    const body = json(res);
    assert.equal(body.code, 'away_team_claim_unsettleable');
    assert.match(body.problem, /already landed/);
    assert.equal(body.recorded, true);
    assert.equal(body.replayed, false);

    assert.equal(await credits(p), paid);
    assert.equal((await captainRow(p)).xp, xp);
    assert.deepEqual(await crewRow(team.science), science);
    assert.deepEqual(await hold(p), cargo);
    assert.equal((await records(p)).length, 1);
    assert.equal((await refusals(p)).length, 1);
    const manifest = json(await crewManifest(p)).manifest;
    assert.equal(Buffer.from(manifest.last_claim_nonce, 'base64').toString('hex'), nonceHexOf(second));

    // A repeat is answered with the first refusal, and the first claim is still answered with its settlement.
    const again = json(await settle(p, second));
    assert.equal(again.code, 'away_team_claim_unsettleable');
    assert.equal(again.replayed, true);
    assert.equal(again.recorded_at, body.recorded_at);
    assert.equal(json(await settle(p, first)).code, 'away_team_claim_replayed');
    assert.equal((await refusals(p)).length, 1);
  });

  test('a spent site is refused for good even when the claim would also be refused for the moment', async () => {
    const p = await newPilot('SpentFirst');
    const team = await anchorTeam(p);
    assert.equal((await settle(p, anchorClaim(p, team))).statusCode, 200);
    // The engineer is still traumatized by the first landing.
    const res = await settle(p, anchorClaim(p, team));
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(json(res).code, 'away_team_claim_unsettleable');
    assert.equal(json(res).recorded, true);
  });

  test('another pilot may land the same site, and the pilot may land another', async () => {
    const p = await newPilot('First');
    const other = await newPilot('Second');
    const claimFor = async (pilot, member, siteNodeH3) =>
      settle(pilot, signedClaim(pilot, [member], { siteNodeH3, rewardCredits: 1000, captainXp: 0 }));
    const mine = await addCrew(p, { crewClass: 'SCIENCE' });
    const theirs = await addCrew(other, { crewClass: 'SCIENCE' });
    assert.equal((await claimFor(p, mine, SITE)).statusCode, 200);
    assert.equal((await claimFor(other, theirs, SITE)).statusCode, 200);
    assert.equal((await claimFor(p, mine, SITE_2)).statusCode, 200);
    assert.equal((await records(p)).length, 2);
    assert.equal((await records(other)).length, 1);
  });

  test('a claim that was refused, for the moment or for good, does not use the site up', async () => {
    const p = await newPilot('Unspent');
    const team = await anchorTeam(p);
    const unsettleable = await settle(p, anchorClaim(p, team, { outcomeTier: 0 }));
    assert.equal(json(unsettleable).code, 'away_team_claim_unsettleable');
    await setCredits(p, MAX_REWARD_CREDITS);
    assert.equal(json(await settle(p, anchorClaim(p, team))).code, 'credit_overflow');
    await setCredits(p, 0);
    assert.equal((await settle(p, anchorClaim(p, team))).statusCode, 200);
  });

  test('concurrent claims for one site settle exactly one', async () => {
    const p = await newPilot('Race');
    const member = await addCrew(p, { crewClass: 'SCIENCE', wageShareBp: 1000 });
    const claims = Array.from({ length: 4 }, () => signedClaim(p, [member], { siteNodeH3: SITE_3, rewardCredits: 1000, captainXp: 0 }));
    const results = await Promise.all(claims.map((claim) => settle(p, claim)));
    assert.deepEqual(results.map((res) => res.statusCode).sort(), [200, 409, 409, 409]);
    assert.equal(await credits(p), 900);
    assert.equal((await records(p)).length, 1);
    assert.equal((await refusals(p)).length, 3);
  });

  test('records from before the rule may repeat a site, and the site counts as landed', async () => {
    const p = await newPilot('Before');
    const team = await anchorTeam(p);
    const old = () => ({
      playerId: p.id, spaceshipId: randomUUID(), systemH3: SYSTEM, planetId: 'planet-4a', siteNodeH3: SITE, outcomeTier: 2,
      grossCredits: 100, crewWageShareCredits: 0, netCredits: 100, captainXp: 0,
      nonceHex: randomBytes(16).toString('hex'), completedAt: new Date(Date.now() - 60 * MIN)
    });
    await app.prisma.expeditionRecord.create({ data: old() });
    await app.prisma.expeditionRecord.create({ data: old() });

    const res = await settle(p, anchorClaim(p, team));
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(json(res).code, 'away_team_claim_unsettleable');
    assert.equal(await credits(p), 0);
    assert.equal((await records(p)).length, 2);
  });
});

describe('a claim naming crew who have since been permanently removed', () => {
  const dismiss = (pilot, member) =>
    call(pilot, 'POST', '/game/crew/dismiss', { crewId: member.id, dockedReceipt: dockedReceipt(pilot) });

  test('settles for the members who remain, discards the departed member and is recorded', async () => {
    const p = await newPilot('Departed');
    const team = await anchorTeam(p);
    const claim = anchorClaim(p, team, { completedAtMs: Date.now() - 2 * MIN });
    assert.equal((await dismiss(p, team.engineer)).statusCode, 200);

    const res = await settle(p, claim);
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.equal(body.recorded, true);
    assert.equal(body.crew_share_credits, 680); // the remaining Science's 8 % of 8500
    assert.equal(body.net_credits, 8500 - 680);
    assert.equal(await credits(p), 8500 - 680);
    assert.equal(body.xp_awarded, 250);
    assert.equal(body.recovered_lots, 1);
    assert.deepEqual(body.crew.map((entry) => entry.crew_id), [team.science.id]);
    assert.equal((await crewRow(team.science)).morale, 89);
    const manifest = json(await crewManifest(p)).manifest;
    assert.equal(Buffer.from(manifest.last_claim_nonce, 'base64').toString('hex'), nonceHexOf(claim));
    assert.equal(json(await settle(p, claim)).code, 'away_team_claim_replayed');
  });

  test('settles the rewards when the whole away team is gone', async () => {
    const p = await newPilot('AllGone');
    const member = await addCrew(p, { crewClass: 'SCIENCE', wageShareBp: 1000 });
    assert.equal((await dismiss(p, member)).statusCode, 200);
    const res = await settle(p, signedClaim(p, [member], { rewardCredits: 1000, captainXp: 0 }));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).net_credits, 1000);
    assert.equal((await records(p)).length, 1);
  });

  test("another pilot's removed member is still refused", async () => {
    const p = await newPilot('Borrower');
    const other = await newPilot('Lender');
    const theirs = await addCrew(other, { crewClass: 'PILOT' });
    assert.equal((await dismiss(other, theirs)).statusCode, 200);
    const res = await settle(p, signedClaim(p, [theirs]));
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(json(res).code, 'away_team_crew_not_aboard');
    assert.equal((await records(p)).length, 0);
  });
});
