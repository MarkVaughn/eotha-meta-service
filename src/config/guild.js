// The mercenary guild's neutral ground (merc-shipyard design §4.7, eotha-contracts 1.47.0 "Guild neutral ground and
// wardens"). The system around a guild shipyard is the guild's: a fight the pilot opens there, against any NPC, is a
// crime the engine signs into the fight's CombatOutcomeClaim as `crime_guild_id`. The guild is no faction, so the crime
// changes no standing and issues no citation; this service bans the pilot from every guild shipyard instead.

// The guilds a claim may name (CombatOutcomeClaim.crime_guild_id); the contract rejects any other. The house of the
// casino ringworlds (eotha-contracts 1.87.0) keeps their neutral ground as the guild keeps its shipyards', with the same
// ladder of bans; each ban bars only its own docks.
export const MERC_GUILD_ID = 'merc-guild';
export const CASINO_GUILD_ID = 'casino-house';
export const CRIME_GUILD_IDS = Object.freeze([MERC_GUILD_ID, CASINO_GUILD_ID]);

// How a guild ban is scoped on the signed enforcement projection: an EnforcementLockout whose `faction_id` is
// "guild:<guild_id>" bars every guild shipyard of that guild (eotha-contracts 1.47.0).
export const guildLockoutScope = (guildId) => `guild:${guildId}`;

// How long a ban runs from the end of the fight that earned it (completed_at_ms), by the pilot's offence streak:
// 24 hours for a first offence, 7 days for a second and 30 days for a third and every later one (design §9 question 5).
// A ban only ever ends with time: no payment, appeal or later fight lifts or shortens it.
export const GUILD_BAN_LADDER_MS = Object.freeze([24 * 60 * 60_000, 7 * 24 * 60 * 60_000, 30 * 24 * 60 * 60_000]);

// An offence (by the fight's completed_at_ms) within this long after the pilot's previous ban by the guild ends, or
// while it still runs, continues the streak and climbs the ladder; a later one starts it again at the first rung.
export const GUILD_BAN_REPEAT_WINDOW_MS = 30 * 24 * 60 * 60_000;

/** How long the ban of the `offences`-th offence of a streak runs (1 for the first). */
export const guildBanLengthMs = (offences) =>
  GUILD_BAN_LADDER_MS[Math.min(Math.max(offences, 1), GUILD_BAN_LADDER_MS.length) - 1];
