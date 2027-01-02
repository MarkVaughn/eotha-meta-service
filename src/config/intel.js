// Station Intel (eotha-contracts `common/v1/intel.proto`, design: the unified Station Intel & Mission Pool report).
// Pure data and functions; the database side is src/lib/intel.js and the routes are src/routes/game/intel.js.
import { FACTION_DISPLAY_REGISTRY } from '../lib/contracts/factions.js';

// The pool and the budget both turn over on the clock hour: hour_epoch = floor(unix ms / 3_600_000).
export const INTEL_HOUR_MS = 3_600_000;
export const hourEpochOf = (ms) => Math.floor(ms / INTEL_HOUR_MS);

// The hourly gathering budget, per account and clock hour: 3 points, never more than 6 whatever a crew adds.
export const BASE_INTEL_BUDGET = 3;
export const MAX_INTEL_BUDGET = 6;
// A Comms Officer adds a point at Adept and two at Master (report 5.2). The captain traits and crew quirks of report 5
// are not wired yet: their catalog text (src/config/captain.js, src/config/crew.js) describes other effects.
export const COMMS_OFFICER_BUDGET_BONUS = Object.freeze({ NOVICE: 0, ADEPT: 1, MASTER: 2 });

// A pool is 8, 10 or 12 regular items (so a regular slot is 0 to 11), 2 of them free ambient items (OQ-5), at one of
// these list prices. The engine appends up to four items after the regular ones, `pool_size` of them: a free drifting body
// call-out at slot pool_size, a free pirate warning at pool_size + 1, a paid raider hideout at pool_size + 2 and (1.48.0)
// a rare guild shipyard lead at pool_size + 3, and (1.87.0) a mess bar's megastructure rumour at pool_size + 4, so the last
// slot is 16. This service sees one relayed item at a time, never the pool, so it checks the slot and the price, not the
// counts. Past the regular slots only an appended item fits (APPENDED_SLOT_CATEGORIES, GUILD_YARD_LEAD_SLOTS for the guild
// shipyard lead and MEGASTRUCTURE_RUMOUR_SLOTS for the rumour).
export const POOL_MAX_ITEMS = 12;
export const BASE_COSTS_CREDITS = Object.freeze([0, 100, 250, 500]);

// A gathered item, and the voucher it may carry, lasts 4 hours (OQ-4).
export const DOSSIER_LIFETIME_MS = 4 * INTEL_HOUR_MS;

// An Unfriendly pilot pays informants 25% more: the Probationary band's `surchargePct` (CLEARANCES below).
export const PROBATIONARY_SURCHARGE_PCT = 25;

// The ring buffer of departures a station keeps for sightings: the newest 10, at most 4 hours old, none shown before
// 15 minutes have passed (report 3 and 6.2). A ship flying with stealth rating 0.40 or more is masked, one under an
// active tier 5 cloak (rating 0.80) is never logged.
export const STATION_SIGHTING_CAP = 10;
export const SIGHTING_WINDOW_MS = 4 * INTEL_HOUR_MS;
export const SIGHTING_DELAY_MS = 15 * 60_000;
export const MASKED_STEALTH_RATING = 0.4;
export const MASKED_SHIP_NAME = 'Unregistered Vessel';
export const UNNAMED_SHIP_NAME = 'Unidentified Vessel';
export const CLOAKED_STEALTH_RATING = 0.8;

// `IntelCategory` numbers; the engine signs the number and the voucher binds it.
export const INTEL_CATEGORIES = Object.freeze({
  INTEL_CATEGORY_OUTFITTER_TIP: 1,
  INTEL_CATEGORY_MISSION_LEAD: 2,
  INTEL_CATEGORY_FACTION_RECRUITMENT: 3,
  INTEL_CATEGORY_AWAY_TEAM_SITE: 4,
  INTEL_CATEGORY_PLAYER_SIGHTING: 5,
  INTEL_CATEGORY_RESOURCE_DEPOSIT: 6,
  INTEL_CATEGORY_DRIFTING_BODY: 7,
  INTEL_CATEGORY_PIRATE_WARNING: 8,
  INTEL_CATEGORY_RAIDER_HIDEOUT: 9,
  INTEL_CATEGORY_GUILD_YARD_LEAD: 10,
  INTEL_CATEGORY_MEGASTRUCTURE_RUMOUR: 11
});
export const INTEL_CATEGORY_NAMES = Object.freeze(Object.fromEntries(Object.entries(INTEL_CATEGORIES).map(([name, value]) => [value, name])));
// What each slot from POOL_MAX_ITEMS on can hold, the guild shipyard lead aside (GUILD_YARD_LEAD_SLOTS): slot 12 is the
// call-out of a 12 item pool or the hideout of a 10 item one, 13 the warning and 14 the hideout of a 12 item pool.
export const APPENDED_SLOT_CATEGORIES = Object.freeze({
  [POOL_MAX_ITEMS]: Object.freeze([INTEL_CATEGORIES.INTEL_CATEGORY_DRIFTING_BODY, INTEL_CATEGORIES.INTEL_CATEGORY_RAIDER_HIDEOUT]),
  [POOL_MAX_ITEMS + 1]: Object.freeze([INTEL_CATEGORIES.INTEL_CATEGORY_PIRATE_WARNING]),
  [POOL_MAX_ITEMS + 2]: Object.freeze([INTEL_CATEGORIES.INTEL_CATEGORY_RAIDER_HIDEOUT])
});
// The guild shipyard lead (1.48.0) sits at slot pool_size + 3 and nowhere else: 11, 13 or 15 for a pool of 8, 10 or 12.
// It is always bought, at this list price.
export const GUILD_YARD_LEAD_SLOTS = Object.freeze([11, 13, 15]);
export const GUILD_YARD_LEAD_COST_CREDITS = 500;
// The megastructure rumour (1.87.0) sits at slot pool_size + 4 and nowhere else. It is always bought, at this price
// exactly, whatever the clearance, and spends no budget, so it is on sale while the engine has one to tell.
export const MEGASTRUCTURE_RUMOUR_SLOTS = Object.freeze([12, 14, 16]);
export const MEGASTRUCTURE_RUMOUR_COST_CREDITS = 200;
// Gathering any item returns a MissionUnlockVoucher bound to the pilot and the intel id (contracts 1.14.0): the engine
// unredacts the item's detail for it (IntelDetailRequest), the only place a paid item's detail comes from. Only a mission
// lead or a faction recruitment call also unlocks a classified mission offer, which POST /game/missions/accept redeems once.
export const VOUCHER_CATEGORIES = Object.freeze(Object.values(INTEL_CATEGORIES));
export const MISSION_UNLOCK_CATEGORIES = Object.freeze([INTEL_CATEGORIES.INTEL_CATEGORY_MISSION_LEAD, INTEL_CATEGORIES.INTEL_CATEGORY_FACTION_RECRUITMENT]);

// The word the backchannel's banner names gamma by: the collective that ends its full name.
const TITHE = FACTION_DISPLAY_REGISTRY.gamma.displayName.split(' ').at(-1).toUpperCase();

// The standing bands of `IntelClearance` and what each terminal shows (report 2.3). `categories` are the kinds of intel
// the band may read at all; gathering a kind a band cannot read is refused, except a free item of FREE_READABLE_CATEGORIES.
// `surchargePct` is what the band adds to a paid item's list price, in percent.
const ALL = Object.values(INTEL_CATEGORIES);
const { INTEL_CATEGORY_OUTFITTER_TIP: TIP, INTEL_CATEGORY_MISSION_LEAD: LEAD, INTEL_CATEGORY_AWAY_TEAM_SITE: SITE, INTEL_CATEGORY_PLAYER_SIGHTING: SIGHTING, INTEL_CATEGORY_RESOURCE_DEPOSIT: DEPOSIT, INTEL_CATEGORY_DRIFTING_BODY: DRIFTING, INTEL_CATEGORY_PIRATE_WARNING: WARNING, INTEL_CATEGORY_RAIDER_HIDEOUT: HIDEOUT, INTEL_CATEGORY_GUILD_YARD_LEAD: YARD_LEAD, INTEL_CATEGORY_MEGASTRUCTURE_RUMOUR: RUMOUR } = INTEL_CATEGORIES;
// A guild shipyard lead (1.48.0) is read by the same bands as a raider hideout: Civilian and above. A megastructure rumour
// (1.87.0) needs no standing of its own: every band that opens the terminal reads it.
export const CLEARANCES = Object.freeze({
  INTEL_CLEARANCE_ACCESS_REFUSED: Object.freeze({ value: 1, minStanding: -1000, categories: Object.freeze([]), surchargePct: 0, banner: '[ACCESS REFUSED: HOSTILE COMBATANT]' }),
  INTEL_CLEARANCE_SYNDICATE_TAP: Object.freeze({ value: 2, minStanding: -749, categories: Object.freeze([TIP, LEAD, RUMOUR]), surchargePct: 0, banner: `[UNREGISTERED ${TITHE} TAP]` }),
  INTEL_CLEARANCE_PROBATIONARY: Object.freeze({ value: 3, minStanding: -499, categories: Object.freeze([TIP, RUMOUR]), surchargePct: PROBATIONARY_SURCHARGE_PCT, banner: '[PROBATIONARY MONITORING ACTIVE]' }),
  INTEL_CLEARANCE_CIVILIAN: Object.freeze({ value: 4, minStanding: -149, categories: Object.freeze([TIP, LEAD, SITE, SIGHTING, DEPOSIT, DRIFTING, WARNING, HIDEOUT, YARD_LEAD, RUMOUR]), surchargePct: 0, banner: '[CIVILIAN TIER GUEST TERMINAL]' }),
  INTEL_CLEARANCE_REGISTERED_OPERATIVE: Object.freeze({ value: 5, minStanding: 150, categories: Object.freeze(ALL), surchargePct: 0, banner: '[CLEARANCE: REGISTERED OPERATIVE]' }),
  INTEL_CLEARANCE_SECURITY_LEVEL_3: Object.freeze({ value: 6, minStanding: 450, categories: Object.freeze(ALL), surchargePct: 0, banner: '[SECURITY CLEARANCE: LEVEL 3 AUTHORIZED]' }),
  INTEL_CLEARANCE_ADMIRALTY: Object.freeze({ value: 7, minStanding: 800, categories: Object.freeze(ALL), surchargePct: 0, banner: '[CLEARED: ADMIRALTY PRIVILEGED ACCESS]' })
});
// What any band that is not refused reads when the item is free, whatever its own categories: a drifting body call-out.
export const FREE_READABLE_CATEGORIES = Object.freeze([DRIFTING]);
export const CLEARANCE_BANDS = Object.freeze(Object.entries(CLEARANCES).map(([name, band]) => Object.freeze({ name, ...band })));

// Flying Colors (500+ with the faction whose colors the pilot flies) count as Paragon at that faction's docks.
export const FLYING_COLORS_CLEARANCE_STANDING = 500;
// The Velvet backchannel opens only at low-security docks (signed LOW or NULL; src/lib/outfitting-station.js).
export const SYNDICATE_TAP = 'INTEL_CLEARANCE_SYNDICATE_TAP';
export const ACCESS_REFUSED = 'INTEL_CLEARANCE_ACCESS_REFUSED';
export const PROBATIONARY = 'INTEL_CLEARANCE_PROBATIONARY';
