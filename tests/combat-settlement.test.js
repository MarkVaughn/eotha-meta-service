// Combat settlement (eotha-contracts 1.33.0, a defeat's fine 1.36.0, the guild crime 1.47.0, the revealed shipyard 1.48.0): the EOTHA_COMBAT_OUTCOME_V1 verifier against the contract's fixed
// vectors, and the one settlement per nonce and per fight shared by the engine's penalty delivery and the client's relay.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, randomBytes, randomUUID, sign } from 'node:crypto';
import { addCrew, app, closeApp, giveSkills, internalRtseHeaders, json, newPilot, rtseKey, setCredits } from './helpers.js';
import env from '../src/config/env.js';
import { COMBAT_CITATION_MS, COMBAT_LOCKOUT_TIER, COMBAT_TRAUMA_DURATION_MS } from '../src/config/combat.js';
import { SETTLEMENT, isUtilized } from '../src/config/crew-morale.js';
import { FLYING_COLORS_MIN_REP } from '../src/config/factions.js';
import {
  canonicalCombatOutcomePayload,
  claimFromJson,
  claimFromProto,
  combatClaimProblem,
  combatCrewXp,
  combatCrime,
  crewFoughtIn,
  combatMoraleReactions,
  combatQuirkReactions,
  isContestedBorder,
  isLateDefeatSettlement,
  privateeringFaction,
  rivalPatrolFaction,
  strikeWingRivalFaction,
  verifyCombatOutcomeClaim
} from '../src/lib/combat-settlement.js';
import { CombatOutcomeClaim } from '../src/lib/contracts/combat.js';
import { stationLockoutRefusal } from '../src/lib/customs.js';
import {
  EnforcementProjection,
  PenaltyAckStatus,
  PenaltyDelivery,
  PenaltyDeliveryAck,
  PenaltyKind,
  PenaltyRejectionReason
} from '../src/lib/contracts/penalty.js';
import { SessionAdmission, ShipResumeState } from '../src/lib/contracts/ship-state.js';

const combatEnabled = env.COMBAT_ENABLED;
before(async () => {
  env.COMBAT_ENABLED = true;
  await app.ready();
});
after(async () => {
  env.COMBAT_ENABLED = combatEnabled;
  await closeApp();
});

const OUTCOME = Object.freeze({ VICTORY_CLEAR: 1, VICTORY_ROUTED: 2, DEFEAT_DISABLED: 3, DISENGAGED: 4, PARLEY_ENDED: 5 });
const ROLE = Object.freeze({ MERCHANT: 1, SENTINEL: 2, PIRATE: 3, RAIDER: 4, MINER: 5, STRIKE_SHIP: 8 });
const COMPONENT = Object.freeze({ HULL: 1, SHIELDS: 5, WEAPONS: 6, ENGINES: 9 });
const MODEST = 'Q02'; // moves neither morale nor seniority XP, so the numbers below are exact
const COOL_HEADED = 'Q04';
const SPARTAN = 'Q14';
const PERFECTIONIST = 'Q15';
const LOYALIST = 'Q16';
const BY_THE_BOOK = 'Q19';

// --- The contract's fixed vectors (eotha-contracts scripts/check-combat-outcome-vector.js) ---------------------------

const HEAD =
  '454f5448415f434f4d4241545f4f5554434f4d455f5631' +
  '07000000' + '70696c6f742d31' +
  '06000000' + '736869702d37' +
  'abababababababababababababababab' +
  '0f000000' + '383832383330383238316666666666';
const TAIL = 'f9464230a1010000' + 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd';
const VECTOR =
  HEAD +
  '02000000' + '03000000' +
  '04000000' + '62657461' + '01' +
  '02000000' + '06000000' +
  '08070000' + 'dc000000' + '96000000' +
  'fbffffff' + '04000000' + '62657461' +
  '0f000000' + '01' + '40000000' +
  '02000000' + '01000000' + '08000000' + '06000000' + '0c000000' +
  '01000000' + '08000000' + '637265772d67756e' +
  '02000000' + '08000000' + '637265772d67756e' + '08000000' + '637265772d656e67' +
  '01000000' +
  '08000000' + '544954414e49554d' +
  '94110000' + '03000000' + '08200000' +
  '0f000000' + '383832383330383238316666666666' +
  '00000000' +
  '10000000' + '444f4d45535449435f4f525f46524545' +
  '08000000' + '626f756e74792d31' +
  '00000000' +
  TAIL;
const SIGNATURE_B64 = '8l7wK9JoSpLJjmRBSXtp+pR/rfcoPL+mmpDOzRAT5cInGs9xvq0/zpgmtANMO8wWzGHoQas+eJdJ/MdYn5ofAQ==';
const DEFEAT_VECTOR =
  HEAD +
  '03000000' + '04000000' +
  '00000000' + '01' +
  '01000000' + '07000000' +
  '00000000' + '28000000' + '5e010000' +
  '00000000' + '00000000' +
  '00000000' + '00' + '00000000' +
  '01000000' + '09000000' + '1e000000' +
  '00000000' + '00000000' + '00000000' +
  '00000000' +
  'c0c20400' +
  TAIL;
const DEFEAT_SIGNATURE_B64 = 'ib3H+XIGNJGpp2DT1ozvOgBUIFgukfd2TRgL7ZVUDIX6px8p/sS+nk8k2wXbK277twFiYilTbyl3Bv3OxdL8BQ==';
// The same defeat with a 500 cr fine (1.36.0): the bytes above, then the fine suffix.
const FINED_DEFEAT_VECTOR = DEFEAT_VECTOR + 'f4010000'; // fine_credits 500
const FINED_DEFEAT_SIGNATURE_B64 = '/kKxOP2lujDQn0wYCPJ/J7Go0WFDrvgJ6HPns4Ps0RNQAdLKPtA2ptozaA2D3wrhPqPLNnKgvRqPBx5SRcEnBQ==';
// Locked-out stations (1.37.0): lp(station_id) of each, signed in a last suffix after the fine suffix.
const STATION_A = '5b0f6c1e-2a7d-4c39-9f4a-1d2e3f4a5b6c';
const STATION_B = 'c3a9d7f0-8b14-4e62-a5d1-7f9e0b2c4d68';
const LP_STATION_A = '24000000' + '35623066366331652d326137642d346333392d396634612d316432653366346135623663';
const LP_STATION_B = '24000000' + '63336139643766302d386231342d346536322d613564312d376639653062326334643638';
// The routed pirate pack naming two stations: the bytes of VECTOR, then the station suffix.
const LOCKED_VECTOR = VECTOR + '02000000' + LP_STATION_A + LP_STATION_B;
const LOCKED_SIGNATURE_B64 = 'STSeagvH6A/sG91Lpa9l25VenfgMTSjU1oPwupoTGPo6SjnqgBchxkWxmySC/op3A+fRXHyKmaUJf6KQ0DwbBw==';
// The defeat with a 30 minute lockout, a 500 cr fine and one station: the fine suffix, then the station suffix.
const LOCKED_FINED_DEFEAT_VECTOR =
  DEFEAT_VECTOR.replace('00000000' + '00' + '00000000' + '01000000', '1e000000' + '00' + '00000000' + '01000000') +
  'f4010000' + '01000000' + LP_STATION_A;
const LOCKED_FINED_DEFEAT_SIGNATURE_B64 = 'scT9yU88GsuFxlDkLagm7afii4dwlSIbraP/XvQn4Tan05m957YOPfjg6wlwt6WZ2P+k0j3Y7+2gaQ1BRyRNBA==';
// The defeat as a crime on guild neutral ground (1.47.0): a 24 hour lockout naming the shipyard, then the guild suffix
// lp(crime_guild_id).
const GUILD_SUFFIX = '0a000000' + '6d6572632d6775696c64'; // "merc-guild"
const GUILD_LOCKED_DEFEAT_VECTOR =
  DEFEAT_VECTOR.replace('00000000' + '00' + '00000000' + '01000000', 'a0050000' + '00' + '00000000' + '01000000')
  + '01000000' + LP_STATION_A;
const GUILD_CRIME_VECTOR = GUILD_LOCKED_DEFEAT_VECTOR + GUILD_SUFFIX;
const GUILD_CRIME_SIGNATURE_B64 = 'pqbKH9BqdQWXH1wGczjMY3eyi2Kz7Mm9IYHutFIu6IcuBMbft2q3klA7phHAqE5HC31pKkL+IKirCJuz53MYCA==';
// The routed pirate pack giving a guild shipyard away (1.48.0): the bytes of VECTOR, then the lead suffix
// lp(revealed_guild_yard_id) || lp(revealed_guild_yard_h3).
const YARD_H3 = '8828308283fffff';
const LEAD_SUFFIX = LP_STATION_A + '0f000000' + '383832383330383238336666666666';
const MERCY_LEAD_VECTOR = VECTOR + LEAD_SUFFIX;
const MERCY_LEAD_SIGNATURE_B64 = 'ZqIija8WDB4A7e/ntDlM8HLWdHfJ6R9T1WUuGPzWZH9wmFd4JCdY16aMikD9QT01GQ4+4NV7hnnAy9kwgo/kAA==';

// The engine key of the vectors: Ed25519 from seed [7; 32].
const vectorKey = createPublicKey(createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
  format: 'der',
  type: 'pkcs8'
}));

const vectorBase = {
  pilotId: 'pilot-1',
  shipId: 'ship-7',
  combatId: Buffer.alloc(16, 0xab),
  systemH3: '8828308281fffff',
  completedAtMs: '1791811012345',
  nonce: Buffer.alloc(16, 0xcd)
};
const fullVector = () => CombatOutcomeClaim.decode(CombatOutcomeClaim.encode(CombatOutcomeClaim.fromPartial({
  ...vectorBase,
  outcome: OUTCOME.VICTORY_ROUTED,
  primaryEnemyRole: ROLE.PIRATE,
  primaryEnemyFaction: 'beta',
  playerInitiated: true,
  enemiesDisabled: 2,
  beatsElapsed: 6,
  rewardCredits: 1800,
  captainXp: 220,
  penaltyCredits: 150,
  factionRepDelta: -5,
  repTargetFaction: 'beta',
  stationLockoutMin: 15,
  issueCustomsCitation: true,
  hullEndPct: 64,
  componentWear: [{ componentType: COMPONENT.HULL, wearPct: 8 }, { componentType: COMPONENT.WEAPONS, wearPct: 12 }],
  injuredCrewIds: ['crew-gun'],
  usedCrewIds: ['crew-gun', 'crew-eng'],
  salvageLots: [{
    resourceType: 'TITANIUM', unitsMilli: 4500, grade: 3, purityBp: 8200, originSystemH3: '8828308281fffff',
    originFactionId: '', customsStatus: 'DOMESTIC_OR_FREE'
  }],
  bountyMissionId: 'bounty-1',
  signature: Buffer.from(SIGNATURE_B64, 'base64')
})).finish());
const defeatVector = () => CombatOutcomeClaim.decode(CombatOutcomeClaim.encode(CombatOutcomeClaim.fromPartial({
  ...vectorBase,
  outcome: OUTCOME.DEFEAT_DISABLED,
  primaryEnemyRole: ROLE.RAIDER,
  playerInitiated: true,
  enemiesDisabled: 1,
  beatsElapsed: 7,
  captainXp: 40,
  penaltyCredits: 350,
  componentWear: [{ componentType: COMPONENT.ENGINES, wearPct: 30 }],
  restoreDurationMs: 312000,
  signature: Buffer.from(DEFEAT_SIGNATURE_B64, 'base64')
})).finish());
const finedDefeatVector = () => CombatOutcomeClaim.decode(CombatOutcomeClaim.encode(CombatOutcomeClaim.fromPartial({
  ...defeatVector(),
  fineCredits: 500,
  signature: Buffer.from(FINED_DEFEAT_SIGNATURE_B64, 'base64')
})).finish());
const lockedVector = () => CombatOutcomeClaim.decode(CombatOutcomeClaim.encode(CombatOutcomeClaim.fromPartial({
  ...fullVector(),
  lockoutStationIds: [STATION_A, STATION_B],
  signature: Buffer.from(LOCKED_SIGNATURE_B64, 'base64')
})).finish());
const lockedFinedDefeatVector = () => CombatOutcomeClaim.decode(CombatOutcomeClaim.encode(CombatOutcomeClaim.fromPartial({
  ...finedDefeatVector(),
  stationLockoutMin: 30,
  lockoutStationIds: [STATION_A],
  signature: Buffer.from(LOCKED_FINED_DEFEAT_SIGNATURE_B64, 'base64')
})).finish());

const guildCrimeVector = () => CombatOutcomeClaim.decode(CombatOutcomeClaim.encode(CombatOutcomeClaim.fromPartial({
  ...defeatVector(),
  stationLockoutMin: 1440,
  lockoutStationIds: [STATION_A],
  crimeGuildId: 'merc-guild',
  signature: Buffer.from(GUILD_CRIME_SIGNATURE_B64, 'base64')
})).finish());

const mercyLeadVector = () => CombatOutcomeClaim.decode(CombatOutcomeClaim.encode(CombatOutcomeClaim.fromPartial({
  ...fullVector(),
  revealedGuildYardId: STATION_A,
  revealedGuildYardH3: YARD_H3,
  signature: Buffer.from(MERCY_LEAD_SIGNATURE_B64, 'base64')
})).finish());

describe('EOTHA_COMBAT_OUTCOME_V1', () => {
  test('signs the contract vectors byte for byte and verifies their signatures', () => {
    const full = claimFromProto(fullVector());
    assert.equal(canonicalCombatOutcomePayload(full).toString('hex'), VECTOR);
    assert.equal(canonicalCombatOutcomePayload(full).length, 312);
    assert.equal(verifyCombatOutcomeClaim(full, vectorKey), true);
    const defeat = claimFromProto(defeatVector());
    assert.equal(canonicalCombatOutcomePayload(defeat).toString('hex'), DEFEAT_VECTOR);
    assert.equal(canonicalCombatOutcomePayload(defeat).length, 185);
    assert.equal(verifyCombatOutcomeClaim(defeat, vectorKey), true);
    assert.equal(verifyCombatOutcomeClaim({ ...defeat, signature: full.signature }, vectorKey), false);
    assert.equal(defeat.fineCredits, 0);
  });

  test('signs a defeat\'s fine as a suffix after the nonce, and only a non-zero one', () => {
    const fined = claimFromProto(finedDefeatVector());
    assert.equal(fined.fineCredits, 500);
    assert.equal(canonicalCombatOutcomePayload(fined).toString('hex'), FINED_DEFEAT_VECTOR);
    assert.equal(canonicalCombatOutcomePayload(fined).length, 189);
    assert.equal(verifyCombatOutcomeClaim(fined, vectorKey), true);
    // Changing or stripping the fine breaks the signature, and so does adding one to an unfined claim.
    for (const fineCredits of [0, 501]) {
      assert.equal(verifyCombatOutcomeClaim({ ...fined, fineCredits }, vectorKey), false, String(fineCredits));
    }
    const defeat = claimFromProto(defeatVector());
    assert.equal(verifyCombatOutcomeClaim({ ...fined, signature: defeat.signature }, vectorKey), false);
    // The relayed proto-JSON carries it too, and a relay that dropped it no longer verifies.
    const relayed = CombatOutcomeClaim.toJSON(finedDefeatVector());
    assert.equal(relayed.fineCredits, 500);
    assert.equal(verifyCombatOutcomeClaim(claimFromJson(relayed), vectorKey), true);
    assert.equal(verifyCombatOutcomeClaim(claimFromJson({ ...relayed, fineCredits: undefined }), vectorKey), false);
    assert.equal(claimFromJson({ ...relayed, fineCredits: -1 }), null);
    assert.equal(claimFromJson({ ...relayed, fineCredits: 2 ** 32 }), null);
  });

  test('signs the locked-out stations as a last suffix, and only a non-empty list', () => {
    for (const [wire, vector, length] of [
      [lockedVector(), LOCKED_VECTOR, 396],
      [lockedFinedDefeatVector(), LOCKED_FINED_DEFEAT_VECTOR, 233]
    ]) {
      const locked = claimFromProto(wire);
      assert.equal(canonicalCombatOutcomePayload(locked).toString('hex'), vector);
      assert.equal(canonicalCombatOutcomePayload(locked).length, length);
      assert.equal(verifyCombatOutcomeClaim(locked, vectorKey), true);
      assert.equal(combatClaimProblem(locked, locked.completedAtMs), null);
      // Stripping, reordering, replacing or adding a station breaks the signature.
      const ids = locked.lockoutStationIds;
      for (const lockoutStationIds of [[], [...ids].reverse(), [STATION_B], [...ids, STATION_B]]) {
        if (lockoutStationIds.join() === ids.join()) continue;
        assert.equal(verifyCombatOutcomeClaim({ ...locked, lockoutStationIds }, vectorKey), false, String(lockoutStationIds));
      }
      // The relayed proto-JSON carries the list too, and a relay that dropped it no longer verifies.
      const relayed = CombatOutcomeClaim.toJSON(wire);
      assert.deepEqual(relayed.lockoutStationIds, ids);
      assert.equal(verifyCombatOutcomeClaim(claimFromJson(relayed), vectorKey), true);
      assert.equal(verifyCombatOutcomeClaim(claimFromJson({ ...relayed, lockoutStationIds: undefined }), vectorKey), false);
    }
    // A claim naming no station signs as before 1.37.0.
    assert.deepEqual(claimFromProto(fullVector()).lockoutStationIds, []);
    assert.equal(canonicalCombatOutcomePayload(claimFromProto(fullVector())).toString('hex'), VECTOR);
    const relayed = CombatOutcomeClaim.toJSON(lockedVector());
    assert.equal(claimFromJson({ ...relayed, lockoutStationIds: STATION_A }), null);
    assert.equal(claimFromJson({ ...relayed, lockoutStationIds: [7] }), null);
    assert.equal(claimFromJson({ ...relayed, lockoutStationIds: Array(65).fill(STATION_A) }), null);
  });

  test('signs a guild crime as a last suffix, and only a non-empty guild', () => {
    const guild = claimFromProto(guildCrimeVector());
    assert.equal(guild.crimeGuildId, 'merc-guild');
    assert.equal(canonicalCombatOutcomePayload(guild).toString('hex'), GUILD_CRIME_VECTOR);
    assert.equal(canonicalCombatOutcomePayload(guild).length, 243);
    assert.equal(verifyCombatOutcomeClaim(guild, vectorKey), true);
    assert.equal(combatClaimProblem(guild, guild.completedAtMs), null);
    // With every suffix the order is fine, stations, guild.
    assert.equal(
      canonicalCombatOutcomePayload({ ...guild, fineCredits: 500 }).toString('hex'),
      GUILD_LOCKED_DEFEAT_VECTOR.slice(0, -('01000000' + LP_STATION_A).length) + 'f4010000' + '01000000' + LP_STATION_A + GUILD_SUFFIX
    );
    // Stripping or replacing the guild breaks the signature.
    for (const crimeGuildId of ['', 'merc-guilds']) {
      assert.equal(verifyCombatOutcomeClaim({ ...guild, crimeGuildId }, vectorKey), false, crimeGuildId);
    }
    // The relayed proto-JSON carries it too, and a relay that dropped it no longer verifies.
    const relayed = CombatOutcomeClaim.toJSON(guildCrimeVector());
    assert.equal(relayed.crimeGuildId, 'merc-guild');
    assert.equal(verifyCombatOutcomeClaim(claimFromJson(relayed), vectorKey), true);
    assert.equal(verifyCombatOutcomeClaim(claimFromJson({ ...relayed, crimeGuildId: undefined }), vectorKey), false);
    assert.equal(claimFromJson({ ...relayed, crimeGuildId: 7 }), null);
    // A claim naming no guild signs as before 1.47.0.
    assert.equal(claimFromProto(defeatVector()).crimeGuildId, '');
    assert.equal(claimFromJson(CombatOutcomeClaim.toJSON(defeatVector())).crimeGuildId, '');
    assert.equal(canonicalCombatOutcomePayload(claimFromProto(defeatVector())).toString('hex'), DEFEAT_VECTOR);
  });

  test('signs a revealed shipyard as a last suffix, and only a non-empty one', () => {
    const lead = claimFromProto(mercyLeadVector());
    assert.equal(lead.revealedGuildYardId, STATION_A);
    assert.equal(lead.revealedGuildYardH3, YARD_H3);
    assert.equal(canonicalCombatOutcomePayload(lead).toString('hex'), MERCY_LEAD_VECTOR);
    assert.equal(canonicalCombatOutcomePayload(lead).length, 371);
    assert.equal(verifyCombatOutcomeClaim(lead, vectorKey), true);
    assert.equal(combatClaimProblem(lead, lead.completedAtMs), null);
    // The lead comes after the guild suffix.
    assert.equal(canonicalCombatOutcomePayload({ ...lead, crimeGuildId: 'merc-guild' }).toString('hex'), VECTOR + GUILD_SUFFIX + LEAD_SUFFIX);
    // Stripping the lead or replacing either half breaks the signature.
    for (const change of [
      { revealedGuildYardId: '', revealedGuildYardH3: '' },
      { revealedGuildYardId: STATION_B },
      { revealedGuildYardH3: '8828308281fffff' }
    ]) {
      assert.equal(verifyCombatOutcomeClaim({ ...lead, ...change }, vectorKey), false, JSON.stringify(change));
    }
    // The relayed proto-JSON carries it too, and a relay that dropped it no longer verifies.
    const relayed = CombatOutcomeClaim.toJSON(mercyLeadVector());
    assert.equal(relayed.revealedGuildYardId, STATION_A);
    assert.equal(verifyCombatOutcomeClaim(claimFromJson(relayed), vectorKey), true);
    assert.equal(verifyCombatOutcomeClaim(claimFromJson({ ...relayed, revealedGuildYardId: undefined, revealedGuildYardH3: undefined }), vectorKey), false);
    assert.equal(claimFromJson({ ...relayed, revealedGuildYardH3: 7 }), null);
    // A claim revealing no shipyard signs as before 1.48.0.
    assert.equal(claimFromProto(fullVector()).revealedGuildYardId, '');
    assert.equal(claimFromJson(CombatOutcomeClaim.toJSON(fullVector())).revealedGuildYardH3, '');
    assert.equal(canonicalCombatOutcomePayload(claimFromProto(fullVector())).toString('hex'), VECTOR);
  });

  test('refuses a revealed shipyard with one field, a malformed one, or one on a fight other than a won pirate fight', () => {
    const lead = claimFromProto(mercyLeadVector());
    const at = lead.completedAtMs;
    assert.match(combatClaimProblem({ ...lead, revealedGuildYardH3: '' }, at), /only one of/);
    assert.match(combatClaimProblem({ ...lead, revealedGuildYardId: '' }, at), /only one of/);
    assert.match(combatClaimProblem({ ...lead, revealedGuildYardId: STATION_A.toUpperCase() }, at), /revealed_guild_yard_id/);
    assert.match(combatClaimProblem({ ...lead, revealedGuildYardH3: '8828308283ffff' }, at), /revealed_guild_yard_h3/);
    assert.equal(combatClaimProblem({ ...lead, outcome: OUTCOME.VICTORY_CLEAR }, at), null);
    for (const change of [{ outcome: OUTCOME.DISENGAGED }, { outcome: OUTCOME.PARLEY_ENDED }, { primaryEnemyRole: ROLE.RAIDER }, { primaryEnemyRole: ROLE.MERCHANT }]) {
      assert.match(combatClaimProblem({ ...lead, ...change }, at), /victory over pirates/, JSON.stringify(change));
    }
  });

  test('any signed field changed breaks the signature', () => {
    const full = claimFromProto(fullVector());
    const changes = {
      pilotId: 'pilot-2', shipId: 'ship-8', systemH3: '8828308283fffff', outcome: OUTCOME.VICTORY_CLEAR,
      primaryEnemyRole: ROLE.RAIDER, primaryEnemyFaction: 'alpha', playerInitiated: false, enemiesDisabled: 3,
      beatsElapsed: 7, rewardCredits: 1801, captainXp: 221, penaltyCredits: 151, factionRepDelta: -6,
      repTargetFaction: 'alpha', stationLockoutMin: 30, issueCustomsCitation: false, hullEndPct: 65,
      componentWear: [full.componentWear[1], full.componentWear[0]], injuredCrewIds: [],
      usedCrewIds: ['crew-eng', 'crew-gun'], salvageLots: [{ ...full.salvageLots[0], purityBp: 8201 }],
      bountyMissionId: 'bounty-2', restoreDurationMs: 90000, completedAtMs: 1791811012344,
      combatId: Buffer.alloc(16, 0xac), nonce: Buffer.alloc(16, 0xce), fineCredits: 1, lockoutStationIds: [STATION_A],
      crimeGuildId: 'merc-guild', revealedGuildYardId: STATION_A
    };
    for (const [field, value] of Object.entries(changes)) {
      assert.equal(verifyCombatOutcomeClaim({ ...full, [field]: value }, vectorKey), false, field);
    }
    // Another key, a short signature and a malformed nonce fail closed rather than throw.
    assert.equal(verifyCombatOutcomeClaim(full, createPublicKey(rtseKey)), false);
    assert.equal(verifyCombatOutcomeClaim({ ...full, signature: full.signature.subarray(1) }, vectorKey), false);
    assert.equal(verifyCombatOutcomeClaim({ ...full, nonce: Buffer.alloc(15) }, vectorKey), false);
  });

  test('reads the relayed proto-JSON to the same signed bytes, enums by name or number', () => {
    const wire = fullVector();
    const relayed = CombatOutcomeClaim.toJSON(wire);
    assert.equal(typeof relayed.outcome, 'string');
    const claim = claimFromJson(relayed);
    assert.equal(canonicalCombatOutcomePayload(claim).toString('hex'), VECTOR);
    assert.equal(verifyCombatOutcomeClaim(claim, vectorKey), true);
    const numbered = claimFromJson({
      ...relayed,
      outcome: OUTCOME.VICTORY_ROUTED,
      primaryEnemyRole: ROLE.PIRATE,
      completedAtMs: 1791811012345,
      componentWear: [{ componentType: 'COMPONENT_TYPE_HULL', wearPct: 8 }, { componentType: COMPONENT.WEAPONS, wearPct: 12 }]
    });
    assert.equal(canonicalCombatOutcomePayload(numbered).toString('hex'), VECTOR);
    // Omitted fields read as their zero values, as proto-JSON omits them.
    const defeat = claimFromJson(CombatOutcomeClaim.toJSON(defeatVector()));
    assert.equal(canonicalCombatOutcomePayload(defeat).toString('hex'), DEFEAT_VECTOR);
  });

  test('refuses a relayed field of the wrong shape', () => {
    const relayed = CombatOutcomeClaim.toJSON(fullVector());
    for (const broken of [
      null, [], 'claim',
      { ...relayed, rewardCredits: 'lots' },
      { ...relayed, rewardCredits: -1 },
      { ...relayed, captainXp: 2 ** 32 },
      { ...relayed, factionRepDelta: 2 ** 31 },
      { ...relayed, playerInitiated: 'yes' },
      { ...relayed, combatId: 'not base64!' },
      { ...relayed, completedAtMs: '1.5' },
      { ...relayed, outcome: 'COMBAT_OUTCOME_SURRENDER' },
      { ...relayed, usedCrewIds: 'crew-gun' },
      { ...relayed, usedCrewIds: Array(65).fill('crew') },
      { ...relayed, componentWear: [null] },
      { ...relayed, pilotId: 'x'.repeat(257) }
    ]) {
      assert.equal(claimFromJson(broken), null, JSON.stringify(broken)?.slice(0, 80));
    }
  });

  test('the contract verifier rules', () => {
    const defeat = claimFromProto(defeatVector());
    const now = defeat.completedAtMs;
    assert.equal(combatClaimProblem(defeat, now), null);
    assert.match(combatClaimProblem({ ...defeat, restoreDurationMs: 89_999 }, now), /restore_duration_ms/);
    assert.match(combatClaimProblem({ ...defeat, restoreDurationMs: 600_001 }, now), /restore_duration_ms/);
    assert.match(combatClaimProblem({ ...defeat, outcome: OUTCOME.VICTORY_CLEAR }, now), /restore_duration_ms/);
    // A fine is signed apart from the tow fee only on a defeat; any other outcome keeps its fine in penalty_credits.
    assert.equal(combatClaimProblem({ ...defeat, fineCredits: 500 }, now), null);
    for (const outcome of [OUTCOME.VICTORY_CLEAR, OUTCOME.VICTORY_ROUTED, OUTCOME.DISENGAGED, OUTCOME.PARLEY_ENDED]) {
      assert.match(combatClaimProblem({ ...defeat, outcome, restoreDurationMs: 0, fineCredits: 1 }, now), /fine_credits/);
      assert.equal(combatClaimProblem({ ...defeat, outcome, restoreDurationMs: 0, fineCredits: 0 }, now), null);
    }
    assert.match(combatClaimProblem({ ...defeat, outcome: 0 }, now), /outcome/);
    assert.match(combatClaimProblem({ ...defeat, outcome: 7 }, now), /outcome/);
    assert.match(combatClaimProblem({ ...defeat, hullEndPct: 101 }, now), /hull_end_pct/);
    assert.match(combatClaimProblem({ ...defeat, combatId: Buffer.alloc(15) }, now), /combat_id/);
    assert.match(combatClaimProblem({ ...defeat, nonce: Buffer.alloc(17) }, now), /nonce/);
    const wear = (entries) => combatClaimProblem({ ...defeat, componentWear: entries }, now);
    assert.match(wear([{ componentType: 9, wearPct: 1 }, { componentType: 9, wearPct: 2 }]), /component/);
    assert.match(wear([{ componentType: 99, wearPct: 1 }]), /component/);
    assert.match(wear([{ componentType: 9, wearPct: 101 }]), /100 points/);
    assert.equal(combatClaimProblem(defeat, now - 60_000), null);
    assert.match(combatClaimProblem(defeat, now - 60_001), /future/);
    // Locked-out stations are lowercase hyphenated UUIDs, named only with a lockout.
    const locked = { ...defeat, stationLockoutMin: 30, lockoutStationIds: [STATION_A, STATION_B] };
    assert.equal(combatClaimProblem(locked, now), null);
    for (const id of [STATION_A.toUpperCase(), STATION_A.replaceAll('-', ''), `${STATION_A}0`, 'alpha', '']) {
      assert.match(combatClaimProblem({ ...locked, lockoutStationIds: [STATION_A, id] }, now), /lockout_station_ids/, id);
    }
    assert.match(combatClaimProblem({ ...locked, stationLockoutMin: 0 }, now), /lockout_station_ids/);
    assert.equal(combatClaimProblem({ ...locked, stationLockoutMin: 0, lockoutStationIds: [] }, now), null);
    // A guild crime (1.47.0) names only the mercenary guild, on a fight the pilot opened, with a station named and no
    // standing change or citation.
    const guild = { ...defeat, stationLockoutMin: 1440, lockoutStationIds: [STATION_A], crimeGuildId: 'merc-guild' };
    assert.equal(combatClaimProblem(guild, now), null);
    assert.match(combatClaimProblem({ ...guild, crimeGuildId: 'iron-covenant' }, now), /crime_guild_id/);
    assert.match(combatClaimProblem({ ...guild, playerInitiated: false }, now), /crime_guild_id/);
    assert.match(combatClaimProblem({ ...guild, factionRepDelta: -5 }, now), /crime_guild_id/);
    assert.match(combatClaimProblem({ ...guild, repTargetFaction: 'alpha' }, now), /crime_guild_id/);
    assert.match(combatClaimProblem({ ...guild, issueCustomsCitation: true }, now), /crime_guild_id/);
    assert.match(combatClaimProblem({ ...guild, stationLockoutMin: 0, lockoutStationIds: [] }, now), /crime_guild_id/);
  });

  test('a defeat settled later than 5 s before the end of its restore is late', () => {
    const claim = { completedAtMs: 1_000_000, restoreDurationMs: 100_000 };
    assert.equal(isLateDefeatSettlement(claim, 1_095_000), false);
    assert.equal(isLateDefeatSettlement(claim, 1_095_001), true);
    assert.equal(isLateDefeatSettlement(claim, 2_000_000), true);
  });

  test('crew seniority XP and utilization in a fight', () => {
    assert.equal(combatCrewXp(0), 30);
    assert.equal(combatCrewXp(200), 50);
    assert.equal(combatCrewXp(350), 80);
    // Only a fight the crew fought teaches them: a win, or one that ran past its first beat.
    assert.equal(crewFoughtIn({ outcome: OUTCOME.DISENGAGED, beatsElapsed: 1 }), false);
    assert.equal(crewFoughtIn({ outcome: OUTCOME.DISENGAGED, beatsElapsed: 2 }), true);
    assert.equal(crewFoughtIn({ outcome: OUTCOME.DEFEAT_DISABLED, beatsElapsed: 1 }), false);
    assert.equal(crewFoughtIn({ outcome: OUTCOME.PARLEY_ENDED, beatsElapsed: 1 }), false);
    assert.equal(crewFoughtIn({ outcome: OUTCOME.VICTORY_CLEAR, beatsElapsed: 1 }), true);
    assert.equal(crewFoughtIn({ outcome: OUTCOME.VICTORY_ROUTED, beatsElapsed: 1 }), true);
    const fight = { kind: SETTLEMENT.COMBAT, usedCrewIds: ['used'] };
    const armed = { weaponsTier: 1, subsystemUse: 0, activeCrew: 1 };
    assert.equal(isUtilized('GUNNER', fight, armed, 'gunner'), true);
    assert.equal(isUtilized('GUNNER', fight, { ...armed, weaponsTier: 0 }, 'gunner'), false);
    assert.equal(isUtilized('SCIENCE', fight, armed, 'used'), true);
    assert.equal(isUtilized('SCIENCE', fight, armed, 'idle'), false);
    // Only a fight's used crew list counts that way.
    assert.equal(isUtilized('SCIENCE', { kind: SETTLEMENT.CARGO_SALE, usedCrewIds: ['used'] }, armed, 'used'), false);
  });
});

// --- Settlement ------------------------------------------------------------------------------------------------------

const lp = (value) => {
  const bytes = Buffer.from(value, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(bytes.length);
  return Buffer.concat([len, bytes]);
};
const u32 = (value) => {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value);
  return buf;
};
const i32 = (value) => {
  const buf = Buffer.alloc(4);
  buf.writeInt32LE(value);
  return buf;
};
const u64 = (value) => {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
};
const flag = (value) => Buffer.from([value ? 1 : 0]);

// The signed bytes, assembled here independently of src/lib/combat-settlement.js (the contract script's encoder).
const signingBytes = (c) => Buffer.concat([
  Buffer.from(`EOTHA_COMBAT_OUTCOME_V${c.assaultMissionId ? 2 : 1}`, 'ascii'), lp(c.pilotId), lp(c.shipId), Buffer.from(c.combatId), lp(c.systemH3),
  u32(c.outcome), u32(c.primaryEnemyRole), lp(c.primaryEnemyFaction), flag(c.playerInitiated), u32(c.enemiesDisabled),
  u32(c.beatsElapsed), u32(c.rewardCredits), u32(c.captainXp), u32(c.penaltyCredits), i32(c.factionRepDelta),
  lp(c.repTargetFaction), u32(c.stationLockoutMin), flag(c.issueCustomsCitation), u32(c.hullEndPct),
  u32(c.componentWear.length), ...c.componentWear.flatMap((w) => [u32(w.componentType), u32(w.wearPct)]),
  u32(c.injuredCrewIds.length), ...c.injuredCrewIds.map(lp), u32(c.usedCrewIds.length), ...c.usedCrewIds.map(lp),
  u32(c.salvageLots.length),
  ...c.salvageLots.flatMap((l) => [
    lp(l.resourceType), u32(l.unitsMilli), u32(l.grade), u32(l.purityBp), lp(l.originSystemH3), lp(l.originFactionId),
    lp(l.customsStatus)
  ]),
  lp(c.bountyMissionId), u32(c.restoreDurationMs), u64(c.completedAtMs), Buffer.from(c.nonce),
  ...(c.fineCredits ? [u32(c.fineCredits)] : []),
  ...(c.lockoutStationIds.length ? [u32(c.lockoutStationIds.length), ...c.lockoutStationIds.map(lp)] : []),
  ...(c.crimeGuildId ? [lp(c.crimeGuildId)] : []),
  ...(c.assaultMissionId ? [lp(c.assaultMissionId)] : [])
]);

const RESTORE_MS = 300_000;

/** A claim the engine signed for `pilot`: a cleared pirate fight unless `overrides` say otherwise. */
function combatClaim(pilot, overrides = {}, signer = rtseKey) {
  const message = CombatOutcomeClaim.fromPartial({
    pilotId: pilot.id,
    combatId: randomBytes(16),
    systemH3: '8828308281fffff',
    outcome: OUTCOME.VICTORY_CLEAR,
    primaryEnemyRole: ROLE.PIRATE,
    primaryEnemyFaction: 'independent',
    playerInitiated: true,
    enemiesDisabled: 1,
    beatsElapsed: 4,
    hullEndPct: 80,
    nonce: randomBytes(16),
    ...overrides,
    completedAtMs: String(overrides.completedAtMs ?? Date.now() - 1_000)
  });
  return { ...message, signature: sign(null, signingBytes(message), signer) };
}

/** A defeat whose restore ends `endsInMs` from now (negative: already over). */
const defeatClaim = (pilot, { endsInMs = RESTORE_MS - 1_000, ...overrides } = {}) => combatClaim(pilot, {
  outcome: OUTCOME.DEFEAT_DISABLED,
  primaryEnemyRole: ROLE.RAIDER,
  hullEndPct: 0,
  penaltyCredits: 350,
  restoreDurationMs: RESTORE_MS,
  completedAtMs: Date.now() + endsInMs - RESTORE_MS,
  ...overrides
});

const deliveryOf = (claim, overrides = {}) => PenaltyDelivery.create({
  deliveryId: `COMBAT_OUTCOME:${claim.pilotId}:${Buffer.from(claim.nonce).toString('hex')}`,
  kind: PenaltyKind.PENALTY_KIND_COMBAT_OUTCOME,
  emittedAtMs: claim.completedAtMs,
  combatOutcome: claim,
  ...overrides
});

const raw = (response) => (Buffer.isBuffer(response.rawPayload) ? response.rawPayload : Buffer.from(response.body, 'binary'));

async function deliver(delivery) {
  const response = await app.inject({
    method: 'POST',
    url: '/internal/v1/rtse/penalty-events',
    headers: { ...internalRtseHeaders, 'content-type': 'application/x-protobuf' },
    payload: Buffer.from(PenaltyDelivery.encode(delivery).finish())
  });
  assert.equal(response.statusCode, 200, response.body);
  return PenaltyDeliveryAck.decode(raw(response));
}

const relay = (pilot, claim) => app.inject({
  method: 'POST', url: '/game/combat/settle', headers: pilot.headers, payload: { claim: CombatOutcomeClaim.toJSON(claim) }
});

async function settled(pilot, claim) {
  const response = await relay(pilot, claim);
  assert.equal(response.statusCode, 200, response.body);
  return json(response);
}

const creditsOf = async (pilot) => (await app.prisma.player.findUnique({ where: { id: pilot.id } })).credits;
const shipOf = (pilot) => app.prisma.spaceship.findFirst({ where: { playerId: pilot.id, active: true }, include: { components: true } });
const crewRow = (id) => app.prisma.crewMember.findUnique({ where: { id } });
const healthOf = async (pilot, type) => (await shipOf(pilot)).components.find((c) => c.type === type).healthPct;

async function armShip(pilot) {
  const ship = await shipOf(pilot);
  await app.prisma.shipComponentRecord.update({ where: { spaceshipId_type: { spaceshipId: ship.id, type: 'WEAPONS' } }, data: { tier: 1 } });
}

async function admissionOf(pilot) {
  const response = await app.inject({ method: 'GET', url: `/internal/v1/rtse/players/${pilot.id}/admission`, headers: internalRtseHeaders });
  assert.equal(response.statusCode, 200, response.body);
  const admission = SessionAdmission.decode(raw(response));
  return admission.resumeState.length ? ShipResumeState.decode(admission.resumeState) : null;
}

describe('a defeat', () => {
  test('a pilot who can pay in time is charged the tow fee once and towed, whichever path comes first', async () => {
    const pilot = await newPilot('Towed');
    await setCredits(pilot, 1_000);
    const claim = defeatClaim(pilot);
    const ack = await deliver(deliveryOf(claim));
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
    assert.equal(ack.enginesOfflineUntilMs, '0');
    assert.ok(ack.projection);
    assert.equal(ack.authorityRevision, ack.projection.authorityRevision);
    assert.equal(await creditsOf(pilot), 650);
    const ship = await shipOf(pilot);
    assert.equal(ship.enginesOfflineUntil, null);
    assert.equal(ship.enginesOfflineStartedAt, null);

    // The relay of the same claim answers with the committed summary and charges nothing more.
    const body = await settled(pilot, claim);
    assert.equal(body.replayed, true);
    assert.equal(body.recoveryMode, 'TOWED');
    assert.equal(body.towFeeCredits, 350);
    assert.equal(body.penaltyCreditsCharged, 350);
    assert.equal(body.enginesOfflineUntilMs, 0);
    assert.equal(body.credits, 650);
    assert.equal(app.jwt.decode(body.token).engines_offline_until_ms, 0);

    // A redelivery is a duplicate of the same revision.
    const again = await deliver(deliveryOf(claim));
    assert.equal(again.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
    assert.equal(again.authorityRevision, ack.authorityRevision);
    assert.equal(again.enginesOfflineUntilMs, '0');
    assert.equal(await creditsOf(pilot), 650);
  });

  test('a pilot who cannot pay is charged nothing and restores in place from the defeat', async () => {
    const pilot = await newPilot('Stranded');
    await setCredits(pilot, 349);
    await app.prisma.pilotShipState.create({
      data: { playerId: pilot.id, stateOrder: 1n, latitude: 37.7749, longitude: -122.4194, headingDeg: 90 }
    });
    const claim = defeatClaim(pilot);
    const completedAtMs = Number(claim.completedAtMs);
    const untilMs = completedAtMs + RESTORE_MS;

    const body = await settled(pilot, claim);
    assert.equal(body.replayed, false);
    assert.equal(body.recoveryMode, 'DISABLED_RESTORING');
    assert.equal(body.settledLate, false);
    assert.equal(body.towFeeCredits, 0);
    assert.equal(body.enginesOfflineStartedAtMs, completedAtMs);
    assert.equal(body.enginesOfflineUntilMs, untilMs);
    assert.equal(body.credits, 349);
    assert.equal(await creditsOf(pilot), 349);

    // The countdown rides on the token and on the admission, exactly as the engine started it.
    const token = app.jwt.decode(body.token);
    assert.equal(token.engines_offline_until_ms, untilMs);
    assert.equal(token.engines_offline_started_at_ms, completedAtMs);
    const resume = await admissionOf(pilot);
    assert.equal(resume.enginesOfflineUntilMs, String(untilMs));
    assert.equal(resume.enginesOfflineStartedAtMs, String(completedAtMs));

    // The engine's delivery of it is a duplicate carrying the same end.
    const ack = await deliver(deliveryOf(claim));
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
    assert.equal(ack.enginesOfflineUntilMs, String(untilMs));
    assert.equal(await creditsOf(pilot), 349);
  });

  test('a late settlement is never towed nor charged, within 5 s of the end in the pilot\'s favour', async () => {
    const pilot = await newPilot('Late');
    await setCredits(pilot, 5_000);
    // The restore ends 3 s from now: inside the 5 s tolerance, so late.
    const late = defeatClaim(pilot, { endsInMs: 3_000 });
    const ack = await deliver(deliveryOf(late));
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
    assert.equal(ack.enginesOfflineUntilMs, String(Number(late.completedAtMs) + RESTORE_MS));
    assert.equal(await creditsOf(pilot), 5_000);
    const body = await settled(pilot, late);
    assert.equal(body.settledLate, true);
    assert.equal(body.recoveryMode, 'DISABLED_RESTORING');

    // 30 s ahead is in time: the fee is taken and the ship towed.
    const inTime = defeatClaim(pilot, { endsInMs: 30_000 });
    assert.equal((await deliver(deliveryOf(inTime))).enginesOfflineUntilMs, '0');
    assert.equal(await creditsOf(pilot), 4_650);
  });

  test('a restore already over is answered with its end and leaves the engines working', async () => {
    const pilot = await newPilot('Restored');
    await app.prisma.pilotShipState.create({
      data: { playerId: pilot.id, stateOrder: 1n, latitude: 37.7749, longitude: -122.4194, headingDeg: 90 }
    });
    const claim = defeatClaim(pilot, { endsInMs: -60_000 });
    const ack = await deliver(deliveryOf(claim));
    assert.equal(ack.enginesOfflineUntilMs, String(Number(claim.completedAtMs) + RESTORE_MS));
    const body = await settled(pilot, claim);
    assert.equal(app.jwt.decode(body.token).engines_offline_until_ms, 0);
    const resume = await admissionOf(pilot);
    assert.equal(resume.enginesOfflineUntilMs, '0');
    assert.equal(resume.enginesOfflineStartedAtMs, '0');
  });

  test('an older defeat settling after a newer one never replaces its countdown', async () => {
    const pilot = await newPilot('Twice');
    const newer = defeatClaim(pilot, { endsInMs: 200_000 });
    const older = defeatClaim(pilot, { endsInMs: 100_000 });
    await deliver(deliveryOf(newer));
    await deliver(deliveryOf(older));
    const ship = await shipOf(pilot);
    assert.equal(ship.enginesOfflineUntil.getTime(), Number(newer.completedAtMs) + RESTORE_MS);
    assert.equal(ship.enginesOfflineStartedAt.getTime(), Number(newer.completedAtMs));
  });

  test('wears components to no less than 10, hurts the injured crew and shocks the rest', async () => {
    const pilot = await newPilot('Battered');
    const engineer = await addCrew(pilot, { crewClass: 'ENGINEER', quirkId: MODEST, morale: 70 });
    const navigator = await addCrew(pilot, { crewClass: 'NAVIGATOR', quirkId: MODEST, morale: 70 });
    const calm = await addCrew(pilot, { crewClass: 'PILOT', quirkId: COOL_HEADED, morale: 70 });
    const claim = defeatClaim(pilot, {
      componentWear: [
        { componentType: COMPONENT.HULL, wearPct: 95 },
        { componentType: COMPONENT.ENGINES, wearPct: 30 },
        { componentType: COMPONENT.SHIELDS, wearPct: 40 } // not installed: no wear
      ],
      injuredCrewIds: [engineer.id, 'someone-else']
    });
    const body = await settled(pilot, claim);
    assert.equal(await healthOf(pilot, 'HULL'), 10);
    assert.equal(await healthOf(pilot, 'ENGINES'), 70);
    assert.deepEqual(body.componentHealth.map((c) => [c.type, c.healthBefore, c.healthAfter]), [['HULL', 100, 10], ['ENGINES', 100, 70]]);

    const hurt = await crewRow(engineer.id);
    assert.equal(hurt.traumaUntil.getTime(), Number(claim.completedAtMs) + COMBAT_TRAUMA_DURATION_MS);
    assert.equal(hurt.traumaType, 'COMBAT_INJURY');
    // No Doctor or Chef aboard: 12 morale each, none for the Cool-Headed member.
    assert.equal(hurt.morale, 58);
    assert.equal((await crewRow(navigator.id)).morale, 58);
    assert.equal((await crewRow(calm.id)).morale, 70);
    const update = body.crewUpdates.find((u) => u.crewId === engineer.id);
    assert.equal(update.moraleShock, 12);
    assert.equal(update.trauma.type, 'COMBAT_INJURY');
  });

  test('a working Doctor or Chef aboard halves the morale shock', async () => {
    const pilot = await newPilot('Cared');
    const doctor = await addCrew(pilot, { crewClass: 'DOCTOR', quirkId: MODEST, morale: 70 });
    const gunner = await addCrew(pilot, { crewClass: 'GUNNER', quirkId: MODEST, morale: 70 });
    await settled(pilot, defeatClaim(pilot));
    assert.equal((await crewRow(doctor.id)).morale, 64);
    assert.equal((await crewRow(gunner.id)).morale, 64);
  });

  test('a fine is taken after the tow, out of what is left, once, whichever path comes first', async () => {
    const pilot = await newPilot('Fined');
    await setCredits(pilot, 1_000);
    const claim = defeatClaim(pilot, { fineCredits: 500 });
    const ack = await deliver(deliveryOf(claim));
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
    assert.equal(ack.enginesOfflineUntilMs, '0');
    assert.equal(await creditsOf(pilot), 150);

    const body = await settled(pilot, claim);
    assert.equal(body.replayed, true);
    assert.equal(body.recoveryMode, 'TOWED');
    assert.equal(body.towFeeCredits, 350);
    assert.equal(body.penaltyCreditsCharged, 350);
    assert.equal(body.fineCreditsCharged, 500);
    assert.equal(body.credits, 150);
    assert.equal((await deliver(deliveryOf(claim))).status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
    assert.equal(await creditsOf(pilot), 150);
  });

  test('a fine never runs into debt: the tow is decided first and the fine takes only what is left', async () => {
    // Enough for the tow but not the whole fine: towed, and the fine takes the rest.
    const towed = await newPilot('FinedShort');
    await setCredits(towed, 600);
    const short = await settled(towed, defeatClaim(towed, { fineCredits: 500 }));
    assert.equal(short.recoveryMode, 'TOWED');
    assert.equal(short.towFeeCredits, 350);
    assert.equal(short.fineCreditsCharged, 250);
    assert.equal(await creditsOf(towed), 0);

    // Not enough for the tow: never towed for want of the fine's credits, and the fine still takes what there is.
    const stranded = await newPilot('FinedStranded');
    await setCredits(stranded, 300);
    const claim = defeatClaim(stranded, { fineCredits: 500 });
    const body = await settled(stranded, claim);
    assert.equal(body.recoveryMode, 'DISABLED_RESTORING');
    assert.equal(body.towFeeCredits, 0);
    assert.equal(body.penaltyCreditsCharged, 0);
    assert.equal(body.fineCreditsCharged, 300);
    assert.equal(body.enginesOfflineUntilMs, Number(claim.completedAtMs) + RESTORE_MS);
    assert.equal(await creditsOf(stranded), 0);

    // Nothing left at all: nothing taken.
    const broke = await newPilot('FinedBroke');
    await setCredits(broke, 0);
    assert.equal((await settled(broke, defeatClaim(broke, { fineCredits: 500 }))).fineCreditsCharged, 0);
    assert.equal(await creditsOf(broke), 0);
  });

  test('a late settlement is never charged the tow fee but still pays the fine, without moving the restore', async () => {
    const pilot = await newPilot('FinedLate');
    await setCredits(pilot, 5_000);
    const late = defeatClaim(pilot, { endsInMs: 3_000, fineCredits: 500 });
    const ack = await deliver(deliveryOf(late));
    assert.equal(ack.enginesOfflineUntilMs, String(Number(late.completedAtMs) + RESTORE_MS));
    assert.equal(await creditsOf(pilot), 4_500);
    const body = await settled(pilot, late);
    assert.equal(body.settledLate, true);
    assert.equal(body.towFeeCredits, 0);
    assert.equal(body.fineCreditsCharged, 500);
  });

  test('a defeat without a fine charges none', async () => {
    const pilot = await newPilot('Unfined');
    await setCredits(pilot, 1_000);
    const body = await settled(pilot, defeatClaim(pilot));
    assert.equal(body.fineCreditsCharged, 0);
    assert.equal(await creditsOf(pilot), 650);
  });

  test('a defeat that also earned siege relief pays the tow out of it', async () => {
    const pilot = await newPilot('Relief');
    const claim = defeatClaim(pilot, { rewardCredits: 600, enemiesDisabled: 1 });
    const body = await settled(pilot, claim);
    assert.equal(body.recoveryMode, 'TOWED');
    assert.equal(body.netCredits, 600);
    assert.equal(await creditsOf(pilot), 250);
  });
});

describe('a victory', () => {
  test('pays the reward, the captain and the standing, and utilizes the Gunner and the crew it used', async () => {
    const pilot = await newPilot('Victor');
    const gunner = await addCrew(pilot, { crewClass: 'GUNNER', quirkId: MODEST, morale: 70 });
    const navigator = await addCrew(pilot, { crewClass: 'NAVIGATOR', quirkId: MODEST, morale: 70 });
    const scientist = await addCrew(pilot, { crewClass: 'SCIENCE', quirkId: MODEST, morale: 70 });
    await armShip(pilot);
    const claim = combatClaim(pilot, {
      rewardCredits: 1_000, captainXp: 200, factionRepDelta: 5, repTargetFaction: 'alpha',
      usedCrewIds: [navigator.id], injuredCrewIds: [scientist.id]
    });
    const body = await settled(pilot, claim);
    assert.equal(body.replayed, false);
    assert.equal(body.outcome, 'VICTORY_CLEAR');
    assert.equal(body.recoveryMode, null);
    assert.equal(body.grossCredits, 1_000);
    assert.equal(body.netCredits, 1_000 - body.crewShareCredits);
    assert.ok(body.crewShareCredits > 0);
    assert.equal(body.credits, body.netCredits);
    assert.equal(body.captainXp, 200);
    assert.equal(body.reputation.factionId, 'alpha');
    assert.equal(body.reputation.delta, 5);

    // combatCrewXp(200) = 50 seniority XP and 4 morale for each utilized member.
    for (const id of [gunner.id, navigator.id]) {
      const row = await crewRow(id);
      assert.equal(row.seniorityXp, 50);
      assert.equal(row.morale, 74);
      assert.equal(row.unutilizedStreak, 0);
    }
    const idle = await crewRow(scientist.id);
    assert.equal(idle.seniorityXp, 0);
    assert.equal(idle.unutilizedStreak, 1);
    assert.equal(idle.traumaUntil.getTime(), Number(claim.completedAtMs) + COMBAT_TRAUMA_DURATION_MS);

    // The engine's delivery of the same claim is a duplicate: nothing is paid twice.
    const ack = await deliver(deliveryOf(claim));
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
    assert.equal(ack.enginesOfflineUntilMs, '0');
    assert.equal(await creditsOf(pilot), body.netCredits);
    assert.equal((await crewRow(gunner.id)).seniorityXp, 50);
    const replay = await settled(pilot, claim);
    assert.equal(replay.replayed, true);
    assert.equal(replay.netCredits, body.netCredits);
  });

  test('an unpaid fight credits only the crew who served, and moves no one\'s morale', async () => {
    const pilot = await newPilot('Unpaid');
    const used = await addCrew(pilot, { crewClass: 'NAVIGATOR', quirkId: MODEST, morale: 70, unutilizedStreak: 2 });
    const idle = await addCrew(pilot, { crewClass: 'SCIENCE', quirkId: MODEST, morale: 70 });
    await settled(pilot, combatClaim(pilot, { outcome: OUTCOME.DISENGAGED, usedCrewIds: [used.id] }));
    const usedRow = await crewRow(used.id);
    assert.equal(usedRow.seniorityXp, 30);
    assert.equal(usedRow.unutilizedStreak, 0);
    assert.equal(usedRow.morale, 70);
    const idleRow = await crewRow(idle.id);
    assert.equal(idleRow.unutilizedStreak, 0);
    assert.equal(idleRow.morale, 70);
  });

  test('an instant disengage teaches the crew nothing; a one-beat win still does', async () => {
    const pilot = await newPilot('Instant');
    const used = await addCrew(pilot, { crewClass: 'NAVIGATOR', quirkId: MODEST, morale: 70, unutilizedStreak: 2 });
    const body = await settled(pilot, combatClaim(pilot, {
      outcome: OUTCOME.DISENGAGED, beatsElapsed: 1, enemiesDisabled: 0, usedCrewIds: [used.id]
    }));
    assert.equal(body.outcome, 'DISENGAGED');
    const row = await crewRow(used.id);
    assert.equal(row.seniorityXp, 0);
    assert.equal(row.unutilizedStreak, 0);
    assert.equal(row.morale, 70);

    await settled(pilot, combatClaim(pilot, { outcome: OUTCOME.VICTORY_CLEAR, beatsElapsed: 1, usedCrewIds: [used.id] }));
    assert.equal((await crewRow(used.id)).seniorityXp, 30);
  });

  test('a parley buyout is taken up to the balance and never beyond', async () => {
    const pilot = await newPilot('Parley');
    await setCredits(pilot, 100);
    const body = await settled(pilot, combatClaim(pilot, { outcome: OUTCOME.PARLEY_ENDED, penaltyCredits: 300 }));
    assert.equal(body.penaltyCreditsCharged, 100);
    assert.equal(await creditsOf(pilot), 0);
  });
});

// --- Post-combat quirk reactions and war privateering (phase M-2B) ---------------------------------------------------

describe('quirk reactions to a fight', () => {
  // The claim fields combatQuirkReactions and privateeringFaction read; a cleared pirate fight unless overridden.
  const fight = (overrides = {}) => ({
    outcome: OUTCOME.VICTORY_CLEAR, primaryEnemyRole: ROLE.PIRATE, primaryEnemyFaction: 'independent',
    playerInitiated: true, hullEndPct: 80, ...overrides
  });
  const member = (quirkId, homeFactionId = 'independent') => ({ quirkId, homeFactionId });
  const lossOf = (m, claim) => combatQuirkReactions(m, claim).map((r) => [r.effect, -(r.moraleLoss ?? 0) + (r.moraleGain ?? 0)]);

  test('a By-the-Book member minds the pilot attacking a merchant or a barge, however it ended', () => {
    const book = member(BY_THE_BOOK);
    for (const role of [ROLE.MERCHANT, ROLE.MINER]) {
      for (const outcome of [OUTCOME.VICTORY_ROUTED, OUTCOME.DEFEAT_DISABLED, OUTCOME.DISENGAGED]) {
        assert.deepEqual(lossOf(book, fight({ primaryEnemyRole: role, outcome })), [['ATTACKED_CIVILIAN', -8]]);
      }
    }
    // Not a fight the NPC opened, and not a pirate, a raider or a sentinel.
    assert.deepEqual(lossOf(book, fight({ primaryEnemyRole: ROLE.MERCHANT, playerInitiated: false })), []);
    for (const role of [ROLE.PIRATE, ROLE.RAIDER, ROLE.SENTINEL]) assert.deepEqual(lossOf(book, fight({ primaryEnemyRole: role })), []);
  });

  test('a Loyalist minds any fight against its home faction and is glad of a win over its rival', () => {
    const alpha = member(LOYALIST, 'alpha');
    for (const outcome of [OUTCOME.VICTORY_CLEAR, OUTCOME.DEFEAT_DISABLED, OUTCOME.DISENGAGED]) {
      assert.deepEqual(lossOf(alpha, fight({ primaryEnemyFaction: 'alpha', outcome, playerInitiated: false })), [['FOUGHT_HOME_FACTION', -12]]);
    }
    assert.deepEqual(lossOf(alpha, fight({ primaryEnemyFaction: 'beta' })), [['BEAT_RIVAL_FACTION', 6]]);
    assert.deepEqual(lossOf(alpha, fight({ primaryEnemyFaction: 'beta', outcome: OUTCOME.VICTORY_ROUTED })), [['BEAT_RIVAL_FACTION', 6]]);
    // No win over the rival, or an enemy of no great faction's side: nothing.
    for (const outcome of [OUTCOME.DEFEAT_DISABLED, OUTCOME.DISENGAGED, OUTCOME.PARLEY_ENDED]) {
      assert.deepEqual(lossOf(alpha, fight({ primaryEnemyFaction: 'beta', outcome })), []);
    }
    for (const faction of ['gamma', 'independent', '']) assert.deepEqual(lossOf(alpha, fight({ primaryEnemyFaction: faction })), []);
    // gamma has no rival; an independent loyalist minds no great faction's fights.
    assert.deepEqual(lossOf(member(LOYALIST, 'gamma'), fight({ primaryEnemyFaction: 'gamma' })), [['FOUGHT_HOME_FACTION', -12]]);
    assert.deepEqual(lossOf(member(LOYALIST, 'gamma'), fight({ primaryEnemyFaction: 'alpha' })), []);
    assert.deepEqual(lossOf(member(LOYALIST, 'independent'), fight({ primaryEnemyFaction: 'independent' })), []);
  });

  test('a Spartan is glad of a damaged win, a Perfectionist minds breaking off', () => {
    const spartan = member(SPARTAN);
    assert.deepEqual(lossOf(spartan, fight({ hullEndPct: 69 })), [['DAMAGED_WIN', 3]]);
    assert.deepEqual(lossOf(spartan, fight({ hullEndPct: 0, outcome: OUTCOME.VICTORY_ROUTED })), [['DAMAGED_WIN', 3]]);
    assert.deepEqual(lossOf(spartan, fight({ hullEndPct: 70 })), []);
    assert.deepEqual(lossOf(spartan, fight({ hullEndPct: 20, outcome: OUTCOME.DISENGAGED })), []);
    const perfectionist = member(PERFECTIONIST);
    assert.deepEqual(lossOf(perfectionist, fight({ outcome: OUTCOME.DISENGAGED })), [['DISENGAGED', -6]]);
    for (const outcome of [OUTCOME.VICTORY_CLEAR, OUTCOME.DEFEAT_DISABLED, OUTCOME.PARLEY_ENDED]) {
      assert.deepEqual(lossOf(perfectionist, fight({ outcome })), []);
    }
    assert.deepEqual(lossOf(member(MODEST), fight({ outcome: OUTCOME.DISENGAGED, primaryEnemyRole: ROLE.MERCHANT })), []);
  });

  test('attacking a merchant or a barge costs the whole crew 5, never stacked on a quirk that already minds it more', () => {
    const reactionOf = (m, claim) => {
      const { civilianAttackLoss, quirkEffects } = combatMoraleReactions(m, claim);
      return [civilianAttackLoss, quirkEffects.map((r) => r.effect)];
    };
    for (const role of [ROLE.MERCHANT, ROLE.MINER]) {
      for (const outcome of [OUTCOME.VICTORY_CLEAR, OUTCOME.DEFEAT_DISABLED, OUTCOME.DISENGAGED, OUTCOME.PARLEY_ENDED]) {
        assert.deepEqual(reactionOf(member(MODEST), fight({ primaryEnemyRole: role, outcome })), [5, []]);
      }
    }
    // A By-the-Book member's 8 and a Loyalist's 12 for its home are larger: they keep those and lose no 5 more.
    assert.deepEqual(reactionOf(member(BY_THE_BOOK), fight({ primaryEnemyRole: ROLE.MERCHANT })), [0, ['ATTACKED_CIVILIAN']]);
    assert.deepEqual(reactionOf(member(LOYALIST, 'alpha'), fight({ primaryEnemyRole: ROLE.MINER, primaryEnemyFaction: 'alpha' })),
      [0, ['FOUGHT_HOME_FACTION']]);
    assert.deepEqual(reactionOf(member(PERFECTIONIST), fight({ primaryEnemyRole: ROLE.MERCHANT, outcome: OUTCOME.DISENGAGED })),
      [0, ['DISENGAGED']]);
    // A gain is no loss: a Spartan or a Loyalist glad of the win still loses the 5.
    assert.deepEqual(reactionOf(member(SPARTAN), fight({ primaryEnemyRole: ROLE.MERCHANT, hullEndPct: 40 })), [5, ['DAMAGED_WIN']]);
    assert.deepEqual(reactionOf(member(LOYALIST, 'alpha'), fight({ primaryEnemyRole: ROLE.MERCHANT, primaryEnemyFaction: 'beta' })),
      [5, ['BEAT_RIVAL_FACTION']]);
    // Not a fight the pilot started, and not a harmless ship: nothing.
    assert.deepEqual(reactionOf(member(MODEST), fight({ primaryEnemyRole: ROLE.MERCHANT, playerInitiated: false })), [0, []]);
    for (const role of [ROLE.PIRATE, ROLE.RAIDER, ROLE.SENTINEL]) {
      assert.deepEqual(reactionOf(member(MODEST), fight({ primaryEnemyRole: role })), [0, []]);
    }
  });

  test('settles each reaction on the crew aboard, after the rest of the fight, and reports it', async () => {
    const pilot = await newPilot('Reactions');
    const book = await addCrew(pilot, { crewClass: 'NAVIGATOR', quirkId: BY_THE_BOOK, morale: 70 });
    const loyalist = await addCrew(pilot, { crewClass: 'SCIENCE', quirkId: LOYALIST, homeFactionId: 'beta', morale: 70 });
    const spartan = await addCrew(pilot, { crewClass: 'PILOT', quirkId: SPARTAN, morale: 70 });
    // A Quartermaster, never utilized by a fight (a Chef would be, with two crew aboard).
    const perfectionist = await addCrew(pilot, { crewClass: 'QUARTERMASTER', quirkId: PERFECTIONIST, morale: 70 });
    const resigned = await addCrew(pilot, { crewClass: 'DOCTOR', quirkId: BY_THE_BOOK, morale: 0 });
    // An unpaid damaged win over a beta merchant the pilot attacked: the attack costs every working member 5 unless its
    // quirk already costs it more, and nothing else moves morale.
    const body = await settled(pilot, combatClaim(pilot, {
      primaryEnemyRole: ROLE.MERCHANT, primaryEnemyFaction: 'beta', hullEndPct: 40
    }));
    assert.equal((await crewRow(book.id)).morale, 62);
    assert.equal((await crewRow(loyalist.id)).morale, 58);
    assert.equal((await crewRow(spartan.id)).morale, 68);
    assert.equal((await crewRow(perfectionist.id)).morale, 65);
    assert.equal((await crewRow(resigned.id)).morale, 0);
    const update = (id) => body.crewUpdates.find((u) => u.crewId === id);
    assert.deepEqual(update(book.id).quirkEffects, [{ quirk: 'BY_THE_BOOK', effect: 'ATTACKED_CIVILIAN', moraleLoss: 8 }]);
    assert.equal(update(book.id).civilianAttackLoss, undefined);
    assert.equal(update(book.id).moraleBefore, 70);
    assert.equal(update(book.id).morale, 62);
    assert.deepEqual(update(loyalist.id).quirkEffects, [{ quirk: 'LOYALIST', effect: 'FOUGHT_HOME_FACTION', moraleLoss: 12 }]);
    assert.equal(update(loyalist.id).civilianAttackLoss, undefined);
    assert.deepEqual(update(spartan.id).quirkEffects, [{ quirk: 'SPARTAN', effect: 'DAMAGED_WIN', moraleGain: 3 }]);
    assert.equal(update(spartan.id).civilianAttackLoss, 5);
    assert.equal(update(spartan.id).morale, 68);
    assert.equal(update(perfectionist.id).civilianAttackLoss, 5);
    assert.equal(update(perfectionist.id).quirkEffects, undefined);
    assert.equal(update(perfectionist.id).moraleBefore, 70);
    assert.equal(update(perfectionist.id).morale, 65);
    assert.equal(update(resigned.id), undefined);

    // Broke off from a pirate: only the Perfectionist minds it.
    await settled(pilot, combatClaim(pilot, { outcome: OUTCOME.DISENGAGED }));
    assert.equal((await crewRow(perfectionist.id)).morale, 59);
    assert.equal((await crewRow(spartan.id)).morale, 68);
    assert.equal((await crewRow(book.id)).morale, 62);
  });

  test('a member the attack on a harmless ship leaves resigned gains nothing back from the fight', async () => {
    const pilot = await newPilot('Walkout');
    const spartan = await addCrew(pilot, { crewClass: 'PILOT', quirkId: SPARTAN, morale: 2 });
    const loyalist = await addCrew(pilot, { crewClass: 'SCIENCE', quirkId: LOYALIST, homeFactionId: 'alpha', morale: 5 });
    const body = await settled(pilot, combatClaim(pilot, {
      primaryEnemyRole: ROLE.MERCHANT, primaryEnemyFaction: 'beta', hullEndPct: 40
    }));
    for (const [{ id }, before] of [[spartan, 2], [loyalist, 5]]) {
      assert.equal((await crewRow(id)).morale, 0);
      const update = body.crewUpdates.find((u) => u.crewId === id);
      assert.equal(update.morale, 0);
      assert.equal(update.civilianAttackLoss, before);
      assert.equal(update.quirkEffects, undefined);
    }
  });

  test('a reaction comes on top of a defeat\'s morale shock', async () => {
    const pilot = await newPilot('Shocked');
    const loyalist = await addCrew(pilot, { crewClass: 'NAVIGATOR', quirkId: LOYALIST, homeFactionId: 'alpha', morale: 70 });
    const body = await settled(pilot, defeatClaim(pilot, { primaryEnemyRole: ROLE.SENTINEL, primaryEnemyFaction: 'alpha', playerInitiated: false }));
    assert.equal((await crewRow(loyalist.id)).morale, 46);
    const update = body.crewUpdates.find((u) => u.crewId === loyalist.id);
    assert.equal(update.moraleBefore, 70);
    assert.equal(update.moraleShock, 12);
    assert.deepEqual(update.quirkEffects, [{ quirk: 'LOYALIST', effect: 'FOUGHT_HOME_FACTION', moraleLoss: 12 }]);
  });
});

describe('war privateering', () => {
  const CONTESTED = Object.freeze({ controllingFactionId: '', neighborFactionIds: ['alpha', '', 'beta', '', '', ''] });

  // Answers every territory lookup from `answer` for the length of `run`, recording the cells asked about.
  async function withTerritory(answer, run) {
    const original = app.territory.lookup;
    const asked = [];
    app.territory.lookup = async (h3Index) => { asked.push(h3Index); return answer; };
    try {
      return await run(asked);
    } finally {
      app.territory.lookup = original;
    }
  }

  // A pilot flying `colors`, with the standing flying them takes (a standing change below it strikes the colors).
  async function privateer(name, colors = 'alpha') {
    const pilot = await newPilot(name);
    if (colors) await app.prisma.playerReputation.create({ data: { playerId: pilot.id, factionId: colors, standing: FLYING_COLORS_MIN_REP } });
    await app.prisma.player.update({ where: { id: pilot.id }, data: { activeColorsFactionId: colors } });
    return pilot;
  }
  // A won raid on a merchant of beta, the rival of alpha.
  const raid = (pilot, overrides = {}) => combatClaim(pilot, {
    primaryEnemyRole: ROLE.MERCHANT, primaryEnemyFaction: 'beta', factionRepDelta: -50, repTargetFaction: 'beta', ...overrides
  });
  const ledgerOf = (pilot) => app.prisma.reputationLedger.findMany({ where: { playerId: pilot.id, reason: 'COMBAT_PRIVATEERING' } });

  test('which fights could pay it, and which systems are contested borders', () => {
    const won = { outcome: OUTCOME.VICTORY_CLEAR, primaryEnemyRole: ROLE.MERCHANT, primaryEnemyFaction: 'beta', playerInitiated: true };
    assert.equal(privateeringFaction(won), 'alpha');
    assert.equal(privateeringFaction({ ...won, primaryEnemyRole: ROLE.MINER, primaryEnemyFaction: 'alpha', outcome: OUTCOME.VICTORY_ROUTED }), 'beta');
    for (const other of [
      { playerInitiated: false },
      { primaryEnemyRole: ROLE.PIRATE },
      { primaryEnemyRole: ROLE.SENTINEL },
      { primaryEnemyFaction: 'gamma' },
      { primaryEnemyFaction: 'independent' },
      { primaryEnemyFaction: '' },
      { outcome: OUTCOME.DISENGAGED },
      { outcome: OUTCOME.DEFEAT_DISABLED }
    ]) assert.equal(privateeringFaction({ ...won, ...other }), null, JSON.stringify(other));

    assert.equal(isContestedBorder(CONTESTED), true);
    assert.equal(isContestedBorder({ controllingFactionId: '', neighborFactionIds: ['alpha', 'alpha', 'gamma'] }), false);
    assert.equal(isContestedBorder({ controllingFactionId: 'alpha', neighborFactionIds: ['alpha', 'beta'] }), false);
    assert.equal(isContestedBorder({ controllingFactionId: '', neighborFactionIds: [] }), false);
    assert.equal(isContestedBorder(null), false);
  });

  test('a won raid on the rival in a contested border pays the colors +10, once', async () => {
    const pilot = await privateer('Privateer');
    await withTerritory(CONTESTED, async (asked) => {
      const claim = raid(pilot);
      const body = await settled(pilot, claim);
      assert.deepEqual(asked, [claim.systemH3]);
      assert.equal(body.reputation.factionId, 'beta');
      assert.equal(body.reputation.delta, -50);
      assert.equal(body.privateering.factionId, 'alpha');
      assert.equal(body.privateering.delta, 10);
      const [entry, ...more] = await ledgerOf(pilot);
      assert.equal(more.length, 0);
      assert.equal(entry.factionId, 'alpha');
      assert.equal(entry.alphaDelta, 10);

      // Delivered again by the engine: a duplicate, paid nothing more.
      const ack = await deliver(deliveryOf(claim));
      assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
      assert.equal((await ledgerOf(pilot)).length, 1);
    });
  });

  test('pays nothing outside a contested border, without the colors, or for a fight that could not earn it', async () => {
    const pilot = await privateer('NoPrize');
    await withTerritory({ controllingFactionId: 'beta', neighborFactionIds: ['alpha', 'beta'] }, async () => {
      assert.equal((await settled(pilot, raid(pilot))).privateering, null);
    });
    await withTerritory(null, async () => {
      assert.equal((await settled(pilot, raid(pilot))).privateering, null);
    });
    await withTerritory(CONTESTED, async (asked) => {
      // Flying beta's colors, the colors of the merchant's own faction.
      const turncoat = await privateer('Turncoat', 'beta');
      assert.equal((await settled(turncoat, raid(turncoat))).privateering, null);
      const unflagged = await privateer('Unflagged', null);
      assert.equal((await settled(unflagged, raid(unflagged))).privateering, null);
      asked.length = 0;
      // A raid broken off, or one the merchant did not lose, never asks the engine.
      assert.equal((await settled(pilot, raid(pilot, { outcome: OUTCOME.DISENGAGED }))).privateering, null);
      assert.equal((await settled(pilot, raid(pilot, { primaryEnemyRole: ROLE.PIRATE }))).privateering, null);
      assert.deepEqual(asked, []);
    });
    assert.equal((await ledgerOf(pilot)).length, 0);
  });
});

// --- Crimes: a merchant, barge or Sentinel attacked in a faction's space (phase 2B) -----------------------------------

describe('crimes', () => {
  // Two stations of the crime's system, as the engine names them (lockout_station_ids, 1.37.0).
  const stationsOfSystem = () => [randomUUID(), randomUUID()].sort();
  // A High-Sec raid as the engine signs it: -100 with alpha, the system's controller, a 30 minute lockout of alpha's
  // stations in the system and a citation.
  const crime = (pilot, overrides = {}) => combatClaim(pilot, {
    primaryEnemyRole: ROLE.MERCHANT, primaryEnemyFaction: 'alpha', factionRepDelta: -100, repTargetFaction: 'alpha',
    stationLockoutMin: 30, issueCustomsCitation: true, lockoutStationIds: stationsOfSystem(), ...overrides
  });
  const tokenFactions = (body) => app.jwt.verify(body.token).factions;
  async function projectionOf(pilot) {
    const response = await app.inject({ method: 'GET', url: `/internal/v1/rtse/players/${pilot.id}/authority`, headers: internalRtseHeaders });
    assert.equal(response.statusCode, 200, response.body);
    return EnforcementProjection.decode(raw(response));
  }
  const projectedLockouts = (projection) => projection.lockouts.map((l) => [l.factionId, l.expiresAtMs]);
  async function listedLockouts(pilot) {
    const response = await app.inject({ method: 'GET', url: '/game/missions/lockouts', headers: pilot.headers });
    assert.equal(response.statusCode, 200, response.body);
    return json(response).lockouts.map((l) => [l.station_id, l.tier, l.until_ms]).sort(([a], [b]) => (a < b ? -1 : 1));
  }

  test('what a claim imposes, and who imposes it', () => {
    const at = 1_800_000_000_000;
    const stations = [STATION_A, STATION_B];
    const signed = {
      completedAtMs: at, stationLockoutMin: 15, issueCustomsCitation: true, repTargetFaction: 'gamma', factionRepDelta: -60,
      lockoutStationIds: stations
    };
    assert.deepEqual(combatCrime(signed), {
      factionId: 'gamma', guildId: null, lockoutStationIds: stations, lockoutUntilMs: at + 15 * 60_000,
      citationIssuedAtMs: at, citationUntilMs: at + COMBAT_CITATION_MS
    });
    assert.deepEqual(combatCrime({ ...signed, issueCustomsCitation: false }), {
      factionId: 'gamma', guildId: null, lockoutStationIds: stations, lockoutUntilMs: at + 15 * 60_000, citationIssuedAtMs: 0, citationUntilMs: 0
    });
    // Each station once.
    assert.deepEqual(combatCrime({ ...signed, lockoutStationIds: [STATION_A, STATION_A] }).lockoutStationIds, [STATION_A]);
    // A claim naming no station (an engine older than 1.37.0) bars none; its citation still stands.
    assert.deepEqual(combatCrime({ ...signed, lockoutStationIds: [] }), {
      factionId: 'gamma', guildId: null, lockoutStationIds: [], lockoutUntilMs: 0, citationIssuedAtMs: at, citationUntilMs: at + COMBAT_CITATION_MS
    });
    assert.deepEqual(combatCrime({ ...signed, stationLockoutMin: 0, lockoutStationIds: [] }), {
      factionId: 'gamma', guildId: null, lockoutStationIds: [], lockoutUntilMs: 0, citationIssuedAtMs: at, citationUntilMs: at + COMBAT_CITATION_MS
    });
    // Signed, but no great faction to punish it.
    for (const repTargetFaction of ['independent', '']) {
      assert.deepEqual(combatCrime({ ...signed, repTargetFaction }), {
        factionId: null, guildId: null, lockoutStationIds: [], lockoutUntilMs: 0, citationIssuedAtMs: 0, citationUntilMs: 0
      });
    }
    assert.equal(combatCrime({ ...signed, stationLockoutMin: 0, issueCustomsCitation: false, lockoutStationIds: [] }), null);
    assert.equal(COMBAT_CITATION_MS, 60 * 60_000);
    assert.equal(COMBAT_LOCKOUT_TIER, 0);
  });

  test('locks the pilot out of the named stations only and cites it, from the end of the fight, once', async () => {
    const pilot = await newPilot('Corsair');
    const claim = crime(pilot);
    const [stationA, stationB] = claim.lockoutStationIds;
    const endMs = Number(claim.completedAtMs);
    const untilMs = endMs + 30 * 60_000;
    const body = await settled(pilot, claim);
    assert.equal(body.reputation.factionId, 'alpha');
    assert.equal(body.reputation.delta, -100);
    assert.deepEqual(body.crime, {
      factionId: 'alpha', guildId: null, lockoutStationIds: [stationA, stationB], lockoutUntilMs: untilMs,
      citationIssuedAtMs: endMs, citationUntilMs: endMs + COMBAT_CITATION_MS
    });
    // The session token lists the locked-out stations, and its citation flag is set as a mining Patrol Alert sets it.
    const factions = tokenFactions(body);
    assert.deepEqual([...factions.active_lockouts].sort(), [stationA, stationB]);
    assert.equal(factions.customs_flagged_until_ms, endMs + COMBAT_CITATION_MS);
    assert.equal(factions.customs_flagged_faction_id, 'alpha');
    assert.deepEqual(await listedLockouts(pilot), [[stationA, COMBAT_LOCKOUT_TIER, untilMs], [stationB, COMBAT_LOCKOUT_TIER, untilMs]]);

    // Those stations refuse their services as after a customs capture; another of alpha's stations does not.
    const refusal = await stationLockoutRefusal(app.prisma, pilot.id, stationA.toUpperCase(), Date.now());
    assert.equal(refusal.code, 'station_locked_out');
    assert.equal(refusal.until_ms, untilMs);
    assert.equal(await stationLockoutRefusal(app.prisma, pilot.id, randomUUID(), Date.now()), null);

    // The signed enforcement projection carries one lockout per station, by station id, and none by faction.
    const nonce = Buffer.from(claim.nonce).toString('hex');
    const projection = await projectionOf(pilot);
    assert.deepEqual(projectedLockouts(projection), [[stationA, String(untilMs)], [stationB, String(untilMs)]]);
    assert.deepEqual(projection.customsCitations.map((c) => [c.citationId, c.factionId, c.issuedAtMs, c.expiresAtMs]), [
      [`combat:${nonce}`, 'alpha', String(endMs), String(endMs + COMBAT_CITATION_MS)]
    ]);

    // The engine's delivery of the same claim is a duplicate, answered with the same projection.
    const ack = await deliver(deliveryOf(claim));
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
    assert.deepEqual(ack.projection.lockouts.map((l) => l.factionId), [stationA, stationB]);
    assert.equal(ack.projection.customsCitations.length, 1);
    assert.equal(await app.prisma.stationLockout.count({ where: { playerId: pilot.id } }), 2);
  });

  test('the engine\'s own delivery imposes it too, and the projection it is answered with carries it', async () => {
    const pilot = await newPilot('Delivered');
    const claim = crime(pilot, { repTargetFaction: 'gamma', primaryEnemyFaction: 'gamma', factionRepDelta: -80, stationLockoutMin: 15 });
    const ack = await deliver(deliveryOf(claim));
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
    const untilMs = String(Number(claim.completedAtMs) + 15 * 60_000);
    assert.deepEqual(projectedLockouts(ack.projection), claim.lockoutStationIds.map((id) => [id, untilMs]));
    assert.deepEqual(ack.projection.customsCitations.map((c) => c.factionId), ['gamma']);
  });

  test('two crimes at one station lock it out until the later end; another station keeps its own', async () => {
    const pilot = await newPilot('Repeat');
    const now = Date.now();
    const [shared, first, second] = [randomUUID(), randomUUID(), randomUUID()];
    await settled(pilot, crime(pilot, { completedAtMs: now - 10 * 60_000, issueCustomsCitation: false, lockoutStationIds: [shared, first] }));
    await settled(pilot, crime(pilot, {
      completedAtMs: now - 1_000, stationLockoutMin: 15, issueCustomsCitation: false, lockoutStationIds: [shared, second]
    }));
    const firstEnd = String(now - 10 * 60_000 + 30 * 60_000); // 20 minutes from now: the later end at the shared station
    const projection = await projectionOf(pilot);
    assert.deepEqual(projectedLockouts(projection), [
      [shared, firstEnd], [first, firstEnd], [second, String(now - 1_000 + 15 * 60_000)]
    ].sort(([a], [b]) => (a < b ? -1 : 1)));
    assert.deepEqual(projection.customsCitations, []);
  });

  test('a customs lockout that ends later keeps its end and tier', async () => {
    const pilot = await newPilot('Captured');
    const station = randomUUID();
    const customsUntil = new Date(Date.now() + 2 * 60 * 60_000);
    await app.prisma.stationLockout.create({ data: { playerId: pilot.id, stationId: station, until: customsUntil, tier: 3 } });
    await settled(pilot, crime(pilot, { issueCustomsCitation: false, lockoutStationIds: [station] }));
    assert.deepEqual(await listedLockouts(pilot), [[station, 3, customsUntil.getTime()]]);
  });

  test('an expired customs lockout gives its tier to no later crime', async () => {
    const pilot = await newPilot('Released');
    const station = randomUUID();
    await app.prisma.stationLockout.create({ data: { playerId: pilot.id, stationId: station, until: new Date(Date.now() - 1000), tier: 3 } });
    const claim = crime(pilot, { issueCustomsCitation: false, lockoutStationIds: [station] });
    await settled(pilot, claim);
    assert.deepEqual(await listedLockouts(pilot), [[station, COMBAT_LOCKOUT_TIER, Number(claim.completedAtMs) + 30 * 60_000]]);
  });

  test('a late settlement can neither extend nor revive them', async () => {
    const pilot = await newPilot('Late');
    // Ended 2 hours ago: the 30 minute lockout and the hour's citation are both over.
    const claim = crime(pilot, { completedAtMs: Date.now() - 2 * 60 * 60_000 });
    const body = await settled(pilot, claim);
    assert.equal(body.crime.factionId, 'alpha');
    assert.equal(tokenFactions(body).customs_flagged_until_ms, 0);
    assert.equal(await app.prisma.stationLockout.count({ where: { playerId: pilot.id } }), 0);
    const projection = await projectionOf(pilot);
    assert.deepEqual(projection.lockouts, []);
    assert.deepEqual(projection.customsCitations, []);
  });

  test('a claim from an engine that names no station bars none, and still cites the pilot', async () => {
    const pilot = await newPilot('Unnamed');
    const claim = crime(pilot, { lockoutStationIds: [] });
    const body = await settled(pilot, claim);
    assert.deepEqual(body.crime.lockoutStationIds, []);
    assert.equal(body.crime.lockoutUntilMs, 0);
    assert.deepEqual(tokenFactions(body).active_lockouts, []);
    const projection = await projectionOf(pilot);
    assert.deepEqual(projection.lockouts, []);
    assert.deepEqual(projection.customsCitations.map((c) => c.factionId), ['alpha']);
  });

  test('a claim with no great faction to punish it, or no crime, imposes nothing', async () => {
    const pilot = await newPilot('Lawful');
    const unpunished = await settled(pilot, crime(pilot, { repTargetFaction: 'independent', primaryEnemyFaction: 'independent', factionRepDelta: -10 }));
    assert.deepEqual(unpunished.crime, { factionId: null, guildId: null, lockoutStationIds: [], lockoutUntilMs: 0, citationIssuedAtMs: 0, citationUntilMs: 0 });
    assert.equal(tokenFactions(unpunished).customs_flagged_until_ms, 0);
    const lawful = await settled(pilot, combatClaim(pilot));
    assert.equal(lawful.crime, null);
    const projection = await projectionOf(pilot);
    assert.deepEqual(projection.lockouts, []);
    assert.deepEqual(projection.customsCitations, []);
  });
});

describe('a fight over a refused patrol order (forced defense, eotha-contracts 1.43.0)', () => {
  // The sentinels attack a ship that refused an order to leave: the engine signs the encounter's whole standing loss
  // (-25) into the fight, which is no crime: no lockout and no citation.
  const refused = (pilot, overrides = {}) => combatClaim(pilot, {
    primaryEnemyRole: ROLE.SENTINEL, primaryEnemyFaction: 'alpha', playerInitiated: false,
    factionRepDelta: -25, repTargetFaction: 'alpha', ...overrides
  });

  test('costs the standing the engine signs, with no lockout or citation, however it ends', async () => {
    for (const [name, claim] of [
      ['Refused', (pilot) => refused(pilot)],
      ['RefusedDefeat', (pilot) => defeatClaim(pilot, {
        primaryEnemyRole: ROLE.SENTINEL, primaryEnemyFaction: 'alpha', playerInitiated: false, factionRepDelta: -25,
        repTargetFaction: 'alpha'
      })],
      // After a mining violation of the same stay took 10, the fight takes the other 15.
      ['RefusedPoacher', (pilot) => refused(pilot, { factionRepDelta: -15 })]
    ]) {
      const pilot = await newPilot(name);
      await app.prisma.playerReputation.upsert({
        where: { playerId_factionId: { playerId: pilot.id, factionId: 'alpha' } },
        create: { playerId: pilot.id, factionId: 'alpha', standing: 100 },
        update: { standing: 100 }
      });
      const signed = claim(pilot);
      const body = await settled(pilot, signed);
      assert.deepEqual(body.reputation, { factionId: 'alpha', delta: signed.factionRepDelta, standing: 100 + signed.factionRepDelta }, name);
      assert.equal(body.crime, null, name);
      assert.equal(await app.prisma.stationLockout.count({ where: { playerId: pilot.id } }), 0, name);
      const player = await app.prisma.player.findUnique({ where: { id: pilot.id } });
      assert.equal(player.customsFlaggedUntil, null, name);
    }
  });
});

describe('one settlement per fight', () => {
  test('a fight signed again with a new nonce is answered with its first settlement, on either path', async () => {
    const pilot = await newPilot('Refought');
    await setCredits(pilot, 1_000);
    const combatId = randomBytes(16);
    const first = defeatClaim(pilot, { combatId });
    const body = await settled(pilot, first);
    assert.equal(body.replayed, false);
    assert.equal(await creditsOf(pilot), 650);

    // The engine restarted before it recorded the first claim and signed the fight again, with a fresh nonce.
    const again = defeatClaim(pilot, { combatId });
    const ack = await deliver(deliveryOf(again));
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
    assert.equal(ack.enginesOfflineUntilMs, '0');
    const replay = await settled(pilot, again);
    assert.equal(replay.replayed, true);
    assert.equal(replay.nonce, Buffer.from(first.nonce).toString('hex'));
    assert.equal(replay.combatId, combatId.toString('hex'));
    assert.equal(replay.towFeeCredits, 350);
    assert.equal(replay.credits, 650);
    assert.equal(await creditsOf(pilot), 650);
    const rows = await app.prisma.combatLedger.findMany({ where: { pilotId: pilot.id } });
    assert.deepEqual(rows.map((row) => [row.nonce, row.combatId]), [[Buffer.from(first.nonce).toString('hex'), combatId.toString('hex')]]);
  });

  test('another pilot\'s fight with the same id is its own', async () => {
    const [one, two] = [await newPilot('FightOne'), await newPilot('FightTwo')];
    const combatId = randomBytes(16);
    for (const pilot of [one, two]) {
      await setCredits(pilot, 1_000);
      assert.equal((await settled(pilot, defeatClaim(pilot, { combatId }))).replayed, false);
      assert.equal(await creditsOf(pilot), 650);
    }
  });
});

describe('refusals', () => {
  test('the relay refuses a claim not signed for the pilot, a tampered one and a malformed one', async () => {
    const pilot = await newPilot('Relay');
    const other = await newPilot('Other');
    const res = await relay(pilot, combatClaim(other));
    assert.equal(res.statusCode, 403);
    assert.equal(json(res).code, 'combat_claim_invalid');

    const tampered = { ...combatClaim(pilot, { rewardCredits: 10 }), rewardCredits: 10_000 };
    assert.equal((await relay(pilot, tampered)).statusCode, 403);

    const unsettleable = combatClaim(pilot, { restoreDurationMs: 90_000 });
    const refused = await relay(pilot, unsettleable);
    assert.equal(refused.statusCode, 403);
    assert.match(json(refused).problem, /restore_duration_ms/);

    // A fine signed on anything but a defeat can never settle.
    const finedVictory = await relay(pilot, combatClaim(pilot, { fineCredits: 100 }));
    assert.equal(finedVictory.statusCode, 403);
    assert.match(json(finedVictory).problem, /fine_credits/);

    const malformed = await app.inject({
      method: 'POST', url: '/game/combat/settle', headers: pilot.headers,
      payload: { claim: { ...CombatOutcomeClaim.toJSON(combatClaim(pilot)), rewardCredits: 'lots' } }
    });
    assert.equal(malformed.statusCode, 400);
    assert.equal(json(malformed).code, 'combat_claim_malformed');
    assert.equal(await creditsOf(pilot), 0);
  });

  test('the delivery refuses a mismatched id and a bad signature', async () => {
    const pilot = await newPilot('Delivery');
    const claim = defeatClaim(pilot);
    const mismatched = await deliver(deliveryOf(claim, { deliveryId: `COMBAT_OUTCOME:${pilot.id}:00` }));
    assert.equal(mismatched.status, PenaltyAckStatus.PENALTY_ACK_STATUS_REJECTED);
    assert.equal(mismatched.rejectionReason, PenaltyRejectionReason.PENALTY_REJECTION_REASON_DELIVERY_ID_MISMATCH);
    const forged = await deliver(deliveryOf({ ...claim, penaltyCredits: 1 }));
    assert.equal(forged.status, PenaltyAckStatus.PENALTY_ACK_STATUS_REJECTED);
    assert.equal(forged.rejectionReason, PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF);
    const addedFine = await deliver(deliveryOf({ ...claim, fineCredits: 1 }));
    assert.equal(addedFine.rejectionReason, PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF);
    const finedVictory = combatClaim(pilot, { fineCredits: 100 });
    const victoryAck = await deliver(deliveryOf(finedVictory));
    assert.equal(victoryAck.rejectionReason, PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF);
    const wrongKind = await deliver(deliveryOf(claim, { kind: PenaltyKind.PENALTY_KIND_CUSTOMS_SEIZURE }));
    assert.equal(wrongKind.rejectionReason, PenaltyRejectionReason.PENALTY_REJECTION_REASON_KIND_PROOF_MISMATCH);
    assert.equal(await app.prisma.combatLedger.count({ where: { pilotId: pilot.id } }), 0);
  });

  test('a nonce settled for one pilot is refused for another', async () => {
    const first = await newPilot('First');
    const second = await newPilot('Second');
    const nonce = randomBytes(16);
    await settled(first, combatClaim(first, { nonce }));
    const ack = await deliver(deliveryOf(defeatClaim(second, { nonce })));
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_REJECTED);
    const res = await relay(second, combatClaim(second, { nonce }));
    assert.equal(res.statusCode, 409);
    assert.equal(json(res).code, 'combat_nonce_conflict');
  });

  test('without COMBAT_ENABLED neither path settles anything', async () => {
    const pilot = await newPilot('Disabled');
    env.COMBAT_ENABLED = false;
    try {
      const claim = defeatClaim(pilot);
      const ack = await deliver(deliveryOf(claim));
      assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_REJECTED);
      assert.equal(ack.rejectionReason, PenaltyRejectionReason.PENALTY_REJECTION_REASON_UNSUPPORTED_KIND);
      const res = await relay(pilot, claim);
      assert.equal(res.statusCode, 404);
      assert.equal(json(res).code, 'combat_disabled');
      assert.equal(await app.prisma.combatLedger.count({ where: { pilotId: pilot.id } }), 0);
    } finally {
      env.COMBAT_ENABLED = true;
    }
  });
});

describe('rival patrols (Faction Envoy)', () => {
  test('a won fight against a sentinel of a faction with a rival, whoever started it', () => {
    const won = { outcome: OUTCOME.VICTORY_CLEAR, primaryEnemyRole: ROLE.SENTINEL, primaryEnemyFaction: 'beta', playerInitiated: false };
    assert.equal(rivalPatrolFaction(won), 'alpha');
    assert.equal(rivalPatrolFaction({ ...won, primaryEnemyFaction: 'alpha', outcome: OUTCOME.VICTORY_ROUTED, playerInitiated: true }), 'beta');
    for (const other of [
      { primaryEnemyRole: ROLE.MERCHANT },
      { primaryEnemyRole: ROLE.PIRATE },
      { primaryEnemyFaction: 'gamma' },
      { primaryEnemyFaction: 'independent' },
      { outcome: OUTCOME.DISENGAGED },
      { outcome: OUTCOME.DEFEAT_DISABLED },
      { assaultMissionId: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c' }
    ]) assert.equal(rivalPatrolFaction({ ...won, ...other }), null, JSON.stringify(other));
  });

  test('pays +15 with the rival once, on top of what the fight changes, and only to a Faction Envoy', async () => {
    for (const [skills, delta] of [[[], null], [['C4_FACTION_ENVOY'], 15]]) {
      const pilot = await newPilot('Envoy');
      await giveSkills(pilot, skills);
      const claim = combatClaim(pilot, {
        primaryEnemyRole: ROLE.SENTINEL, primaryEnemyFaction: 'beta', factionRepDelta: -50, repTargetFaction: 'beta'
      });
      const body = await settled(pilot, claim);
      assert.equal(body.reputation.delta, -50);
      assert.deepEqual(body.rivalPatrol, delta && { factionId: 'alpha', delta, standing: delta });
      await deliver(deliveryOf(claim));
      const entries = await app.prisma.reputationLedger.findMany({ where: { playerId: pilot.id, reason: 'COMBAT_RIVAL_PATROL' } });
      assert.equal(entries.length, delta ? 1 : 0);
    }
  });
});

describe('strike wings (eotha-contracts 1.82.0)', () => {
  const won = (overrides = {}) => ({
    outcome: OUTCOME.VICTORY_CLEAR, primaryEnemyRole: ROLE.STRIKE_SHIP, primaryEnemyFaction: 'beta', playerInitiated: false,
    ...overrides
  });

  test('a victory the pilot did not open over a wing of a faction with a rival', () => {
    assert.equal(strikeWingRivalFaction(won()), 'alpha');
    assert.equal(strikeWingRivalFaction(won({ primaryEnemyFaction: 'alpha', outcome: OUTCOME.VICTORY_ROUTED })), 'beta');
    for (const other of [
      { playerInitiated: true },
      { primaryEnemyRole: ROLE.SENTINEL },
      { primaryEnemyFaction: 'gamma' },
      { primaryEnemyFaction: 'independent' },
      { primaryEnemyFaction: '' },
      { outcome: OUTCOME.DISENGAGED },
      { outcome: OUTCOME.DEFEAT_DISABLED }
    ]) assert.equal(strikeWingRivalFaction(won(other)), null, JSON.stringify(other));
  });

  test('pays +25 with the rival once, whatever the number of ships, beside the signed loss', async () => {
    const pilot = await newPilot('WingBreaker');
    const claim = combatClaim(pilot, won({ enemiesDisabled: 2, factionRepDelta: -100, repTargetFaction: 'beta' }));
    const body = await settled(pilot, claim);
    assert.deepEqual(body.reputation, { factionId: 'beta', delta: -100, standing: -100 });
    assert.deepEqual(body.strikeWing, { factionId: 'alpha', delta: 25, standing: 25 });
    assert.equal(body.rivalPatrol, null);
    assert.equal(body.crime, null);
    await deliver(deliveryOf(claim));
    const entries = await app.prisma.reputationLedger.findMany({ where: { playerId: pilot.id, reason: 'COMBAT_STRIKE_WING' } });
    assert.equal(entries.length, 1);
  });

  test('a gamma wing costs its standing and earns none', async () => {
    const pilot = await newPilot('VeilBreaker');
    const body = await settled(pilot, combatClaim(pilot, won({
      primaryEnemyFaction: 'gamma', enemiesDisabled: 1, factionRepDelta: -50, repTargetFaction: 'gamma'
    })));
    assert.deepEqual(body.reputation, { factionId: 'gamma', delta: -50, standing: -50 });
    assert.equal(body.strikeWing, null);
  });
});

describe('assault fights (eotha-contracts 1.83.0)', () => {
  const MISSION = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';
  // The "assault-commander" vector of eotha-contracts testdata/relay/combat_outcome_claim_golden.json.
  const SIGNATURE = '5Bz97dS1iazFG/tMxpBg1bhLzgO/A4otyWKeftcOCaZZ75tnrI4vHTHlGqX3/faLs0isNEeAej3cafkhmFQXBw==';
  const commanderVector = () => CombatOutcomeClaim.decode(CombatOutcomeClaim.encode(CombatOutcomeClaim.fromPartial({
    ...vectorBase,
    outcome: OUTCOME.VICTORY_CLEAR,
    primaryEnemyRole: ROLE.STRIKE_SHIP,
    primaryEnemyFaction: 'beta',
    playerInitiated: true,
    enemiesDisabled: 2,
    beatsElapsed: 8,
    captainXp: 300,
    hullEndPct: 40,
    assaultMissionId: MISSION,
    signature: Buffer.from(SIGNATURE, 'base64')
  })).finish());

  test('a claim with an assault mission signs under V2 with the mission last', () => {
    const claim = claimFromProto(commanderVector());
    const bytes = canonicalCombatOutcomePayload(claim);
    assert.equal(bytes.length, 221);
    assert.equal(bytes.subarray(0, 23).toString('ascii'), 'EOTHA_COMBAT_OUTCOME_V2');
    assert.equal(bytes.subarray(-36).toString('utf8'), MISSION);
    assert.equal(verifyCombatOutcomeClaim(claim, vectorKey), true);
    assert.equal(verifyCombatOutcomeClaim(claimFromJson(CombatOutcomeClaim.toJSON(commanderVector())), vectorKey), true);
    // Stripping the mission would pass the fight off as a strike wing's.
    assert.equal(verifyCombatOutcomeClaim({ ...claim, assaultMissionId: '' }, vectorKey), false);
    assert.equal(combatClaimProblem(claim, claim.completedAtMs), null);
    assert.match(combatClaimProblem({ ...claim, assaultMissionId: 'mission-1' }, claim.completedAtMs), /assault_mission_id/);
  });

  test('a victory over a strike ship in an assault gives no wing standing, and the signed loss is all it moves', async () => {
    const pilot = await newPilot('Assaulter');
    const overrides = {
      primaryEnemyRole: ROLE.STRIKE_SHIP, primaryEnemyFaction: 'beta', playerInitiated: false, assaultMissionId: MISSION,
      factionRepDelta: -50, repTargetFaction: 'beta'
    };
    assert.equal(strikeWingRivalFaction({ ...overrides, outcome: OUTCOME.VICTORY_CLEAR }), null);
    const body = await settled(pilot, combatClaim(pilot, overrides));
    assert.equal(body.strikeWing, null);
    assert.deepEqual(body.reputation, { factionId: 'beta', delta: -50, standing: -50 });
    const rows = await app.prisma.reputationLedger.findMany({ where: { playerId: pilot.id, reason: { startsWith: 'COMBAT' } } });
    assert.deepEqual(rows.map((row) => row.reason), ['COMBAT_SETTLED']);
  });

  test('the engine delivers an assault claim as it delivers any other', async () => {
    const pilot = await newPilot('Delivered');
    const claim = combatClaim(pilot, { assaultMissionId: MISSION, factionRepDelta: -50, repTargetFaction: 'beta' });
    const ack = await deliver(deliveryOf(claim));
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
  });
});
