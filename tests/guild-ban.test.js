// Guild bans (eotha-contracts 1.47.0, merc-shipyard design §4.7): a fight the pilot opens on a guild shipyard's neutral
// ground is a crime no faction punishes. Its claim locks the yard out and bans the pilot from every shipyard of the guild,
// for 24 hours, then 7 days, then 30 days as offences repeat within 30 days of the previous ban's end; the ban reaches the engine on the signed
// enforcement projection as a "guild:merc-guild" lockout, and this service sells the guild's berths and opens its yards'
// services to no banned pilot.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, sign } from 'node:crypto';
import {
  app, berthHailReceipt, call, closeApp, credits, dockedReceipt, internalRtseHeaders, json, newPilot, rtseKey, setCredits
} from './helpers.js';
import env from '../src/config/env.js';
import {
  GUILD_BAN_LADDER_MS, GUILD_BAN_REPEAT_WINDOW_MS, MERC_GUILD_ID, guildBanLengthMs, guildLockoutScope
} from '../src/config/guild.js';
import { combatCrime, crimeFaction, crimeGuild } from '../src/lib/combat-settlement.js';
import { CombatOutcomeClaim } from '../src/lib/contracts/combat.js';
import { EnforcementProjection, PenaltyAckStatus, PenaltyDelivery, PenaltyDeliveryAck, PenaltyKind } from '../src/lib/contracts/penalty.js';
import { DockableKind, Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import { FLYING_COLORS_MIN_REP } from '../src/config/factions.js';
import { dockedGateRefusal } from '../src/lib/docked-gate.js';
import { guildBanRefusal } from '../src/lib/guild-ban.js';

const combatEnabled = env.COMBAT_ENABLED;
before(async () => {
  env.COMBAT_ENABLED = true;
  await app.ready();
});
after(async () => {
  env.COMBAT_ENABLED = combatEnabled;
  await closeApp();
});

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const OUTCOME = Object.freeze({ VICTORY_CLEAR: 1, DEFEAT_DISABLED: 3 });
const ROLE = Object.freeze({ MERCHANT: 1, PIRATE: 3, RAIDER: 4 });
const SHIPYARD = DockableKind.DOCKABLE_KIND_SHIPYARD;
const GUILD_SCOPE = 'guild:merc-guild';

// The signed bytes, assembled here independently of src/lib/combat-settlement.js (the contract script's encoder).
const u32 = (value) => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; };
const i32 = (value) => { const b = Buffer.alloc(4); b.writeInt32LE(value); return b; };
const u64 = (value) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
const lp = (value) => Buffer.concat([u32(Buffer.byteLength(value)), Buffer.from(value, 'utf8')]);
const flag = (value) => Buffer.from([value ? 1 : 0]);
const signingBytes = (c) => Buffer.concat([
  Buffer.from('EOTHA_COMBAT_OUTCOME_V1', 'ascii'), lp(c.pilotId), lp(c.shipId), Buffer.from(c.combatId), lp(c.systemH3),
  u32(c.outcome), u32(c.primaryEnemyRole), lp(c.primaryEnemyFaction), flag(c.playerInitiated), u32(c.enemiesDisabled),
  u32(c.beatsElapsed), u32(c.rewardCredits), u32(c.captainXp), u32(c.penaltyCredits), i32(c.factionRepDelta),
  lp(c.repTargetFaction), u32(c.stationLockoutMin), flag(c.issueCustomsCitation), u32(c.hullEndPct),
  u32(c.componentWear.length), u32(c.injuredCrewIds.length), u32(c.usedCrewIds.length), u32(c.salvageLots.length),
  lp(c.bountyMissionId), u32(c.restoreDurationMs), u64(c.completedAtMs), Buffer.from(c.nonce),
  ...(c.fineCredits ? [u32(c.fineCredits)] : []),
  ...(c.lockoutStationIds.length ? [u32(c.lockoutStationIds.length), ...c.lockoutStationIds.map(lp)] : []),
  ...(c.crimeGuildId ? [lp(c.crimeGuildId)] : [])
]);

/**
 * A guild crime the engine signed for `pilot`: a pirate fight the pilot opened at the yard `yard`, won, with the
 * contract's 24 hour lockout of the yard and no standing change or citation. `overrides` replace any field.
 */
function guildCrime(pilot, { yard = randomUUID(), ...overrides } = {}) {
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
    stationLockoutMin: 1440,
    lockoutStationIds: [yard],
    crimeGuildId: MERC_GUILD_ID,
    nonce: randomBytes(16),
    ...overrides,
    completedAtMs: String(overrides.completedAtMs ?? Date.now() - 1_000)
  });
  return { ...message, signature: sign(null, signingBytes(message), rtseKey) };
}

const relay = (pilot, claim) => call(pilot, 'POST', '/game/combat/settle', { claim: CombatOutcomeClaim.toJSON(claim) });
async function settled(pilot, claim) {
  const response = await relay(pilot, claim);
  assert.equal(response.statusCode, 200, response.body);
  return json(response);
}
const raw = (response) => (Buffer.isBuffer(response.rawPayload) ? response.rawPayload : Buffer.from(response.body, 'binary'));
async function deliver(claim) {
  const delivery = PenaltyDelivery.create({
    deliveryId: `COMBAT_OUTCOME:${claim.pilotId}:${Buffer.from(claim.nonce).toString('hex')}`,
    kind: PenaltyKind.PENALTY_KIND_COMBAT_OUTCOME,
    emittedAtMs: claim.completedAtMs,
    combatOutcome: claim
  });
  const response = await app.inject({
    method: 'POST',
    url: '/internal/v1/rtse/penalty-events',
    headers: { ...internalRtseHeaders, 'content-type': 'application/x-protobuf' },
    payload: Buffer.from(PenaltyDelivery.encode(delivery).finish())
  });
  assert.equal(response.statusCode, 200, response.body);
  return PenaltyDeliveryAck.decode(raw(response));
}
async function projectionOf(pilot) {
  const response = await app.inject({ method: 'GET', url: `/internal/v1/rtse/players/${pilot.id}/authority`, headers: internalRtseHeaders });
  assert.equal(response.statusCode, 200, response.body);
  return EnforcementProjection.decode(raw(response));
}
const projectedLockouts = (projection) => projection.lockouts.map((l) => [l.factionId, l.expiresAtMs]);
const banRow = (pilot) => app.prisma.guildBan.findUnique({ where: { playerId_guildId: { playerId: pilot.id, guildId: MERC_GUILD_ID } } });
async function lockoutsOf(pilot) {
  const response = await call(pilot, 'GET', '/game/missions/lockouts');
  assert.equal(response.statusCode, 200, response.body);
  return json(response);
}

describe('the guild ban ladder', () => {
  test('24 hours, then 7 days, then 30 days for a third offence and every later one', () => {
    assert.equal(MERC_GUILD_ID, 'merc-guild');
    assert.equal(guildLockoutScope(MERC_GUILD_ID), GUILD_SCOPE);
    assert.deepEqual(GUILD_BAN_LADDER_MS, [DAY, 7 * DAY, 30 * DAY]);
    assert.equal(GUILD_BAN_REPEAT_WINDOW_MS, 30 * DAY);
    assert.deepEqual([1, 2, 3, 4, 9].map(guildBanLengthMs), [DAY, 7 * DAY, 30 * DAY, 30 * DAY, 30 * DAY]);
  });

  test('what a guild crime imposes: the yard\'s lockout, by no faction and with no citation', () => {
    const at = 1_800_000_000_000;
    const yard = randomUUID();
    const signed = {
      completedAtMs: at, stationLockoutMin: 1440, issueCustomsCitation: false, repTargetFaction: '', factionRepDelta: 0,
      lockoutStationIds: [yard, yard], crimeGuildId: MERC_GUILD_ID
    };
    assert.equal(crimeFaction(signed), null);
    assert.equal(crimeGuild(signed), MERC_GUILD_ID);
    assert.deepEqual(combatCrime(signed), {
      factionId: null, guildId: MERC_GUILD_ID, lockoutStationIds: [yard], lockoutUntilMs: at + DAY,
      citationIssuedAtMs: 0, citationUntilMs: 0
    });
    // A faction crime names no guild.
    assert.equal(crimeGuild({ ...signed, crimeGuildId: '' }), null);
    assert.equal(combatCrime({ ...signed, crimeGuildId: '', repTargetFaction: 'alpha' }).guildId, null);
  });
});

describe('settling a guild crime', () => {
  test('locks out the yard and bans the pilot from every guild shipyard for 24 hours, once', async () => {
    const pilot = await newPilot('Brawler');
    const yard = randomUUID();
    const claim = guildCrime(pilot, { yard });
    const endMs = Number(claim.completedAtMs);
    const body = await settled(pilot, claim);
    assert.deepEqual(body.crime, {
      factionId: null, guildId: MERC_GUILD_ID, lockoutStationIds: [yard], lockoutUntilMs: endMs + DAY,
      citationIssuedAtMs: 0, citationUntilMs: 0
    });
    assert.deepEqual(body.guildBan, { guildId: MERC_GUILD_ID, offences: 1, untilMs: endMs + DAY });
    // The guild is no faction: no standing moves and no transponder flag is set.
    assert.equal(body.reputation, null);
    const factions = app.jwt.verify(body.token).factions;
    assert.equal(factions.customs_flagged_until_ms, 0);
    // The token lists only the yard; the ban reaches the engine on the projection.
    assert.deepEqual(factions.active_lockouts, [yard]);

    const projection = await projectionOf(pilot);
    assert.deepEqual(projectedLockouts(projection), [[yard, String(endMs + DAY)], [GUILD_SCOPE, String(endMs + DAY)]]);
    assert.deepEqual(projection.customsCitations, []);

    const listed = await lockoutsOf(pilot);
    assert.deepEqual(listed.lockouts.map((l) => l.station_id), [yard]);
    assert.equal(listed.guild_bans.length, 1);
    assert.deepEqual(
      [listed.guild_bans[0].guild_id, listed.guild_bans[0].offences, listed.guild_bans[0].until_ms],
      [MERC_GUILD_ID, 1, endMs + DAY]
    );
    assert.ok(listed.guild_bans[0].remaining_ms > 0 && listed.guild_bans[0].remaining_ms <= DAY);

    // The engine's delivery of the same claim is a duplicate: the offence is counted once.
    const ack = await deliver(claim);
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE);
    assert.deepEqual(projectedLockouts(ack.projection), projectedLockouts(projection));
    const row = await banRow(pilot);
    assert.equal(row.offences, 1);
    assert.equal(row.until.getTime(), endMs + DAY);
  });

  test('the engine\'s own delivery bans the pilot too', async () => {
    const pilot = await newPilot('Delivered');
    const claim = guildCrime(pilot, { outcome: OUTCOME.DEFEAT_DISABLED, hullEndPct: 0, restoreDurationMs: 300_000 });
    const ack = await deliver(claim);
    assert.equal(ack.status, PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED);
    const lockouts = projectedLockouts(ack.projection);
    assert.deepEqual(lockouts.at(-1), [GUILD_SCOPE, String(Number(claim.completedAtMs) + DAY)]);
  });

  test('repeat offences within 30 days climb to 7 and then 30 days; the ban runs from the latest', async () => {
    const pilot = await newPilot('Repeat');
    const now = Date.now();
    const first = await settled(pilot, guildCrime(pilot, { completedAtMs: now - 20 * DAY }));
    assert.deepEqual([first.guildBan.offences, first.guildBan.untilMs], [1, now - 19 * DAY]);
    // An offence settled after its ban would be over still counts, but bans nothing now.
    assert.deepEqual((await projectionOf(pilot)).lockouts, []);
    const second = await settled(pilot, guildCrime(pilot, { completedAtMs: now - 10 * DAY }));
    assert.deepEqual([second.guildBan.offences, second.guildBan.untilMs], [2, now - 3 * DAY]);
    const third = await settled(pilot, guildCrime(pilot, { completedAtMs: now - 1_000 }));
    assert.deepEqual([third.guildBan.offences, third.guildBan.untilMs], [3, now - 1_000 + 30 * DAY]);
    const fourth = await settled(pilot, guildCrime(pilot, { completedAtMs: now }));
    assert.deepEqual([fourth.guildBan.offences, fourth.guildBan.untilMs], [4, now + 30 * DAY]);
    const projection = await projectionOf(pilot);
    assert.deepEqual(projection.lockouts.filter((l) => l.factionId === GUILD_SCOPE).map((l) => l.expiresAtMs), [String(now + 30 * DAY)]);
  });

  test('an offence soon after a served 30 day ban stays on the top rung', async () => {
    const pilot = await newPilot('Relapsed');
    const now = Date.now();
    for (const daysAgo of [45, 43, 35]) await settled(pilot, guildCrime(pilot, { completedAtMs: now - daysAgo * DAY }));
    const relapse = await settled(pilot, guildCrime(pilot, { completedAtMs: now - 1_000 }));
    assert.deepEqual([relapse.guildBan.offences, relapse.guildBan.untilMs], [4, now - 1_000 + 30 * DAY]);
  });

  test('the 30 day window opens when the previous ban ends, whichever claim settles first', async () => {
    const later = Date.now() - 1_000;
    for (const [earlier, offences, length] of [[later - 31 * DAY, 2, 7 * DAY], [later - 31 * DAY - 1, 1, DAY]]) {
      for (const order of [[earlier, later], [later, earlier]]) {
        const pilot = await newPilot('Edge');
        for (const completedAtMs of order) await settled(pilot, guildCrime(pilot, { completedAtMs }));
        const row = await banRow(pilot);
        assert.deepEqual([row.offences, row.until.getTime()], [offences, later + length]);
      }
    }
  });

  test('the ladder alone sets the ban\'s length, however long the claim locks the yard out', async () => {
    const pilot = await newPilot('LongLock');
    const claim = guildCrime(pilot, { stationLockoutMin: 10 * 1440 });
    const body = await settled(pilot, claim);
    assert.equal(body.guildBan.untilMs, Number(claim.completedAtMs) + DAY);
  });

  test('a guild crime earns no privateering standing, even on a contested border', async () => {
    const pilot = await newPilot('NoLetter');
    await app.prisma.playerReputation.create({ data: { playerId: pilot.id, factionId: 'alpha', standing: FLYING_COLORS_MIN_REP } });
    await app.prisma.player.update({ where: { id: pilot.id }, data: { activeColorsFactionId: 'alpha' } });
    const original = app.territory.lookup;
    app.territory.lookup = async () => ({ controllingFactionId: '', neighborFactionIds: ['alpha', '', 'beta', '', '', ''] });
    try {
      const body = await settled(pilot, guildCrime(pilot, { primaryEnemyRole: ROLE.MERCHANT, primaryEnemyFaction: 'beta' }));
      assert.equal(body.privateering, null);
    } finally {
      app.territory.lookup = original;
    }
    assert.deepEqual(await app.prisma.reputationLedger.findMany({ where: { playerId: pilot.id } }), []);
  });

  test('an offence more than 30 days after the previous ban starts the streak again; one from before the streak leaves it', async () => {
    const pilot = await newPilot('Reformed');
    const now = Date.now();
    await settled(pilot, guildCrime(pilot, { completedAtMs: now - 50 * DAY }));
    await settled(pilot, guildCrime(pilot, { completedAtMs: now - 45 * DAY }));
    const again = await settled(pilot, guildCrime(pilot, { completedAtMs: now - 1_000 }));
    assert.deepEqual([again.guildBan.offences, again.guildBan.untilMs], [1, now - 1_000 + DAY]);
    // A claim for a fight before the streak, settled very late, counts toward nothing and moves nothing.
    const stale = await settled(pilot, guildCrime(pilot, { completedAtMs: now - 40 * DAY }));
    assert.deepEqual([stale.guildBan.offences, stale.guildBan.untilMs], [1, now - 1_000 + DAY]);
    const row = await banRow(pilot);
    assert.equal(row.lastOffenceAt.getTime(), now - 1_000);
  });

  test('an offence settled after a later one still climbs the ladder, and the ban runs from the later fight', async () => {
    const pilot = await newPilot('Shuffled');
    const now = Date.now();
    await settled(pilot, guildCrime(pilot, { completedAtMs: now - 1_000 }));
    const older = await settled(pilot, guildCrime(pilot, { completedAtMs: now - 5 * DAY }));
    assert.deepEqual([older.guildBan.offences, older.guildBan.untilMs], [2, now - 1_000 + 7 * DAY]);
    assert.equal((await banRow(pilot)).lastOffenceAt.getTime(), now - 1_000);
  });

  test('a ban never cuts short one already running', async () => {
    const pilot = await newPilot('Standing');
    const until = new Date(Date.now() + 60 * DAY);
    await app.prisma.guildBan.create({
      data: { playerId: pilot.id, guildId: MERC_GUILD_ID, until, offences: 1, lastOffenceAt: new Date(Date.now() - 31 * DAY) }
    });
    const body = await settled(pilot, guildCrime(pilot));
    assert.deepEqual([body.guildBan.offences, body.guildBan.untilMs], [2, until.getTime()]);
  });

  test('a claim breaking the guild crime rules is refused and bans nothing', async () => {
    const pilot = await newPilot('Forged');
    for (const overrides of [
      { crimeGuildId: 'iron-covenant' },
      { playerInitiated: false },
      { factionRepDelta: -10, repTargetFaction: 'alpha' },
      { issueCustomsCitation: true },
      { stationLockoutMin: 0, lockoutStationIds: [] }
    ]) {
      const response = await relay(pilot, guildCrime(pilot, overrides));
      assert.equal(response.statusCode, 403, JSON.stringify(overrides));
      assert.equal(json(response).code, 'combat_claim_invalid');
      assert.match(json(response).problem, /crime_guild_id/);
    }
    assert.equal(await banRow(pilot), null);
  });
});

describe('a banned pilot at the guild\'s shipyards', () => {
  async function bannedPilot(prefix) {
    const pilot = await newPilot(prefix);
    await setCredits(pilot, 5_000);
    await settled(pilot, guildCrime(pilot));
    return pilot;
  }

  test('is sold no berth permit at any yard, and is answered with none it bought before', async () => {
    const pilot = await newPilot('NoBerth');
    await setCredits(pilot, 5_000);
    const otherYard = randomUUID();
    const bought = berthHailReceipt(pilot, { stationEntityId: otherYard });
    assert.equal((await call(pilot, 'POST', '/game/dock/berth', { hailReceipt: bought })).statusCode, 200);
    await settled(pilot, guildCrime(pilot));
    const balance = await credits(pilot);

    for (const hailReceipt of [berthHailReceipt(pilot), berthHailReceipt(pilot, { stationEntityId: otherYard }), bought]) {
      const response = await call(pilot, 'POST', '/game/dock/berth', { hailReceipt });
      assert.equal(response.statusCode, 403, response.body);
      const body = json(response);
      assert.equal(body.code, 'station_locked_out');
      assert.equal(body.guild_id, MERC_GUILD_ID);
      assert.equal(body.station_id, hailReceipt.stationEntityId);
      assert.ok(body.remaining_ms > 0);
    }
    assert.equal(await credits(pilot), balance);
  });

  test('is refused every docked service at a guild shipyard, and nowhere else', async () => {
    const pilot = await bannedPilot('NoService');
    const atYard = dockedReceipt(pilot, { dockableKind: SHIPYARD, wealth: Wealth.WEALTH_THRIVING });
    const board = await call(pilot, 'POST', '/game/crew/board', { dockedReceipt: atYard });
    assert.equal(board.statusCode, 403, board.body);
    assert.deepEqual([json(board).code, json(board).guild_id, json(board).station_id], ['station_locked_out', MERC_GUILD_ID, atYard.dockedEntityId]);
    // Another dock does business with the pilot as before.
    const elsewhere = await call(pilot, 'POST', '/game/crew/board', { dockedReceipt: dockedReceipt(pilot) });
    assert.equal(elsewhere.statusCode, 200, elsewhere.body);
  });

  test('the docked gate checks the ban at a guild shipyard only, after the station lockout and before the berth', async () => {
    const pilot = await bannedPilot('Gate');
    const request = { user: { sub: pilot.id } };
    const nowMs = Date.now();
    const yard = { dockableKind: SHIPYARD, dockedEntityId: randomUUID(), dockedAtMs: String(nowMs) };
    const [status, body] = await dockedGateRefusal(request, app.prisma, yard, { nowMs });
    assert.deepEqual([status, body.code, body.guild_id], [403, 'station_locked_out', MERC_GUILD_ID]);
    // The yard the crime named is locked out by its own row, which answers first.
    const [crimeYard] = (await app.prisma.stationLockout.findMany({ where: { playerId: pilot.id } })).map((row) => row.stationId);
    const [, first] = await dockedGateRefusal(request, app.prisma, { ...yard, dockedEntityId: crimeYard }, { nowMs });
    assert.equal(first.guild_id, undefined);
    assert.equal(first.code, 'station_locked_out');
    // With the lockout skipped (completing or abandoning a mission), the ban is skipped too and the berth answers.
    const [skipped] = await dockedGateRefusal(request, app.prisma, yard, { nowMs, lockout: false });
    assert.equal(skipped, 402);
    // Any other dock is not the guild's.
    assert.equal(await dockedGateRefusal(request, app.prisma, { ...yard, dockableKind: DockableKind.DOCKABLE_KIND_TRADING }, { nowMs }), null);
  });

  test('the ban ends with time', async () => {
    const pilot = await bannedPilot('Served');
    const row = await banRow(pilot);
    const after = row.until.getTime();
    assert.notEqual(await guildBanRefusal(app.prisma, pilot.id, randomUUID(), after - 1), null);
    assert.equal(await guildBanRefusal(app.prisma, pilot.id, randomUUID(), after), null);
    assert.equal(await guildBanRefusal(app.prisma, randomUUID(), randomUUID(), Date.now()), null);
  });
});
