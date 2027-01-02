import { CASINO_GUILD_ID, GUILD_BAN_REPEAT_WINDOW_MS, MERC_GUILD_ID, guildBanLengthMs } from '../config/guild.js';

// Guild bans (merc-shipyard design §4.7, eotha-contracts 1.47.0). A fight the pilot opens on a guild shipyard's neutral
// ground bans it from every shipyard of the guild, for a time that climbs with its offences (src/config/guild.js). One
// GuildBan row per (pilot, guild) keeps the ban's end and the offence streak. The signed enforcement projection carries
// a running ban as a "guild:<guild_id>" lockout, which the engine enforces at every guild shipyard; this service refuses
// the guild's berth permits and its yards' docked services to a banned pilot.

/**
 * Inside `tx`, holding the pilot's lock: records the offence of a guild crime that ended at `offenceAtMs` (the fight's
 * completed_at_ms) and bans the pilot from the guild's shipyards. An offence no more than GUILD_BAN_REPEAT_WINDOW_MS
 * after the pilot's ban by the guild ends climbs the ladder; a later one starts the streak again. A claim that settled
 * after one for a later fight climbs the ladder if the streak's latest offence came within the window after the end of
 * the first-rung ban it would have earned, and otherwise leaves the streak as it is. Known limit: the row keeps no
 * offence history, so claims settling out of order can count fewer offences, and ban for less long, than the same
 * claims settling in order. The ban runs for its rung's length from the streak's latest offence (this one, unless an
 * offence that ended later settled first), and never ends before a ban already standing. An offence settled after its
 * ban would be over bans nothing now. Returns `{ guildId, offences, untilMs }`.
 */
export async function imposeGuildBan(tx, playerId, { guildId, offenceAtMs }) {
  const where = { playerId_guildId: { playerId, guildId } };
  const existing = await tx.guildBan.findUnique({ where });
  const previousMs = existing?.lastOffenceAt.getTime() ?? -Infinity;
  const previousUntilMs = existing?.until.getTime() ?? -Infinity;
  const fresh = offenceAtMs - previousUntilMs > GUILD_BAN_REPEAT_WINDOW_MS;
  const stale = previousMs - (offenceAtMs + guildBanLengthMs(1)) > GUILD_BAN_REPEAT_WINDOW_MS;
  const offences = fresh ? 1 : stale ? existing.offences : existing.offences + 1;
  const latestMs = Math.max(offenceAtMs, previousMs);
  const untilMs = Math.max(latestMs + guildBanLengthMs(offences), previousUntilMs);
  const lastOffenceAt = new Date(latestMs);
  await tx.guildBan.upsert({
    where,
    update: { until: new Date(untilMs), offences, lastOffenceAt },
    create: { playerId, guildId, until: new Date(untilMs), offences, lastOffenceAt }
  });
  return { guildId, offences, untilMs };
}

/** `db` is the Prisma client or an open transaction. The pilot's guild bans still running at `nowMs`, by guild id. */
export const activeGuildBans = (db, playerId, nowMs) =>
  db.guildBan.findMany({ where: { playerId, until: { gt: new Date(nowMs) } }, orderBy: { guildId: 'asc' } });

const BAN_MESSAGES = Object.freeze({
  [MERC_GUILD_ID]: 'The mercenary guild has banned you from its shipyards.',
  [CASINO_GUILD_ID]: 'The house has banned you from its casinos.'
});

/**
 * `db` is the Prisma client or an open transaction. The 403 body refusing `playerId` the services of the dock
 * `rawStationId` of `guildId` (the mercenary guild's shipyard, or the house's casino ringworld) while that guild's ban of
 * the pilot runs at `nowMs`, or null. Only a dock the engine signed as one of the guild's may be checked with it. The
 * body is a station lockout's, as the engine refuses a banned pilot's hail and docking with its station lockout reasons,
 * and also names the guild.
 */
export async function guildBanRefusal(db, playerId, rawStationId, nowMs, guildId = MERC_GUILD_ID) {
  const row = await db.guildBan.findUnique({ where: { playerId_guildId: { playerId, guildId } } });
  if (!row || row.until.getTime() <= nowMs) return null;
  return {
    error: BAN_MESSAGES[guildId],
    code: 'station_locked_out',
    station_id: String(rawStationId ?? '').toLowerCase(),
    guild_id: row.guildId,
    until_ms: row.until.getTime(),
    remaining_ms: row.until.getTime() - nowMs
  };
}
