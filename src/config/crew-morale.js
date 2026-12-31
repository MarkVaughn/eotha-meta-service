// Crew morale, utilization, seniority and promotion: the rules that move a crew member's morale and
// rank. Pure functions over `member` rows ({ crewClass, rank, morale, quirkId, ... }); the database
// side is src/lib/crew.js. The constants are in src/config/crew.js.
import { traitCrewTerms } from './captain.js';
import {
  CREW_LOYALTY_FACTIONS,
  CREW_TRAINING_FEE_CREDITS,
  CREW_TRAINING_XP_REQ,
  DISGRUNTLED_MORALE_THRESHOLD,
  DOCTOR_COOLDOWN_REDUCTION,
  INSPIRED_MORALE_THRESHOLD,
  MASTER_CHEF_RESTED_MORALE_CAP,
  MAX_CREW_MORALE,
  MAX_SENIORITY_XP,
  MORALE_DECAY_UNUTILIZED,
  MORALE_GAIN_UTILIZED_PAID,
  NOMINAL_MORALE_THRESHOLD,
  PARTISAN_CLEAN_COVERT_MULT,
  PARTISAN_GAIN_WEIGHT,
  PARTISAN_HARM_WEIGHT,
  PARTISAN_MORALE_MAX,
  PARTISAN_MORALE_MIN,
  QUIRKS,
  RANKS,
  RESTED_MORALE_CAP,
  UNUTILIZED_GRACE_MISSIONS,
  effectiveMorale,
  loyaltyTo
} from './crew.js';
import { isAssault } from './missions.js';
import { quirkCredits, quirkMult } from './pilot-quirks.js';

export const MORALE_BANDS = Object.freeze({
  INSPIRED: 'INSPIRED',
  NOMINAL: 'NOMINAL',
  DISGRUNTLED: 'DISGRUNTLED',
  MUTINOUS: 'MUTINOUS',
  RESIGNED: 'RESIGNED'
});

/** The band a member of `quirkId` at `morale` is in (PERFECTIONIST is Inspired from 88, not 85). */
export function moraleBand(morale, quirkId) {
  if (morale >= (QUIRKS[quirkId]?.inspiredAt ?? INSPIRED_MORALE_THRESHOLD)) return MORALE_BANDS.INSPIRED;
  if (morale >= NOMINAL_MORALE_THRESHOLD) return MORALE_BANDS.NOMINAL;
  if (morale >= DISGRUNTLED_MORALE_THRESHOLD) return MORALE_BANDS.DISGRUNTLED;
  return morale > 0 ? MORALE_BANDS.MUTINOUS : MORALE_BANDS.RESIGNED;
}

const clampMorale = (morale) => Math.min(MAX_CREW_MORALE, Math.max(0, morale));

/** The morale a gain of `raw` is worth to `member`: its quirk adds to every gain (GOOD_NATURED +1). */
export const gainAmount = (member, raw) => raw + (QUIRKS[member.quirkId]?.moraleShift ?? 0);

/**
 * The morale a loss of `raw` costs `member`: the captain's traits scale it (C2_SHORE_CONTACTS x0.75) and the
 * quirk takes a point off it (GOOD_NATURED), but a loss is never less than 1.
 */
export const lossAmount = (member, raw, traits = []) =>
  Math.max(1, Math.round(raw * traitCrewTerms(traits).moraleDecayMult) - (QUIRKS[member.quirkId]?.moraleShift ?? 0));

/** `traits` without C2_SHORE_CONTACTS, to work out what a loss would have been without it. */
export const withoutShoreContacts = (traits = []) => traits.filter((id) => id !== 'C2_SHORE_CONTACTS');

/**
 * What an answer adds for a member whose morale fell from `before` to `after`, `bare` being where it would have fallen
 * to without Shore Contacts: `{ moraleLossWithoutShoreContacts }`, or nothing when it lost none or the two agree.
 */
export const shoreContactsNote = (before, after, bare) =>
  (after < before && bare < after ? { moraleLossWithoutShoreContacts: before - bare } : {});

/** A signed change of `delta` as `member` takes it: a gain (gainAmount), a loss (lossAmount, negative) or 0. */
export const changeAmount = (member, delta, traits = []) => {
  if (delta === 0) return 0;
  return delta > 0 ? gainAmount(member, delta) : -lossAmount(member, -delta, traits);
};

/** `morale` after a gain of `raw` (gainAmount). */
export const moraleAfterGain = (member, raw) => clampMorale(member.morale + gainAmount(member, raw));

/** `morale` after a loss of `raw` (lossAmount). */
export const moraleAfterLoss = (member, raw, traits = []) => clampMorale(member.morale - lossAmount(member, raw, traits));

/**
 * `morale` after a gain of `raw` that stops at `cap`: a member already at or above the cap keeps what
 * they have, and the quirk's gain bonus counts.
 */
export function moraleAfterCappedGain(member, raw, cap) {
  if (member.morale >= cap) return member.morale;
  return Math.min(cap, moraleAfterGain(member, raw));
}

// What a settlement is, for the utilization predicates: a mission (`{ kind, type, distanceHexes,
// requiredBerths, covert, reputationChange, factionId, sponsorFactionId, opposedFactionId }`,
// from its signed offer: `sponsorFactionId` is the faction the mission is for (null for one tied to none), `opposedFactionId`
// the one a covert mission works against), a cargo
// sale (an ore sale) or a chart sale
// (`{ kind, chart: 'PLANET' | 'SYSTEM' }`), or (combat, eotha-contracts 1.33.0) a fight's signed CombatOutcomeClaim
// (`{ kind, usedCrewIds }`, the crew whose bridge orders the engine executed).
export const SETTLEMENT = Object.freeze({
  MISSION: 'MISSION',
  CARGO_SALE: 'CARGO_SALE',
  CHART_SALE: 'CHART_SALE',
  COMBAT: 'COMBAT',
  // A repaired merchant's credits (POST /game/npc/rescue): the Engineer helped patch it up. It is never an idle
  // settlement for anyone.
  RESCUE: 'RESCUE'
});

const isMission = (settlement) => settlement.kind === SETTLEMENT.MISSION;
const missionTypeIs = (settlement, type) => isMission(settlement) && settlement.type === type;
const berths = (settlement) => (isMission(settlement) ? settlement.requiredBerths : 0);
const isCombat = (settlement) => settlement.kind === SETTLEMENT.COMBAT;

// Each class's utilization predicate: whether the settlement used the member's skills. `ctx` is
// { weaponsTier, subsystemUse (installed subsystem points / hull budget), activeCrew }. Where the
// design asks about a system's security or nebula, or about faction enforcement, the meta-service has
// no data to answer from, so those clauses are not evaluated.
const UTILIZED_BY = Object.freeze({
  PILOT: (s) => isMission(s) && s.distanceHexes >= 1,
  NAVIGATOR: (s) => (isMission(s) && (s.distanceHexes >= 2 || s.covert))
    || (s.kind === SETTLEMENT.CHART_SALE && s.chart === 'SYSTEM'),
  SCIENCE: (s) => missionTypeIs(s, 'MISSION_TYPE_RESEARCH') || missionTypeIs(s, 'MISSION_TYPE_CHARTING')
    || s.kind === SETTLEMENT.CHART_SALE,
  ENGINEER: (s, ctx) => missionTypeIs(s, 'MISSION_TYPE_GATHER') || s.kind === SETTLEMENT.CARGO_SALE
    || s.kind === SETTLEMENT.RESCUE || ctx.subsystemUse >= 0.8,
  CHEF: (s, ctx) => berths(s) >= 1 || ctx.activeCrew >= 2,
  DOCTOR: (s) => berths(s) >= 1 || (isMission(s) && s.covert),
  GUNNER: (s, ctx) => (missionTypeIs(s, 'MISSION_TYPE_GATHER') || missionTypeIs(s, 'MISSION_TYPE_CONVOY_ESCORT')
    || missionTypeIs(s, 'MISSION_TYPE_BOUNTY') || (isMission(s) && isAssault(s.type))
    || s.kind === SETTLEMENT.CARGO_SALE || isCombat(s)) && ctx.weaponsTier >= 1,
  QUARTERMASTER: (s) => missionTypeIs(s, 'MISSION_TYPE_GATHER') || s.kind === SETTLEMENT.CARGO_SALE || berths(s) >= 1,
  COMMS_OFFICER: (s) => isMission(s) && s.covert,
  DIPLOMAT: (s) => missionTypeIs(s, 'MISSION_TYPE_PASSAGE') || (isMission(s) && s.reputationChange !== 0),
  SMUGGLER: (s) => isMission(s) && (s.covert || s.factionId === 'gamma')
});

/**
 * Whether `settlement` used the skills of a `crewClass` member: its class's predicate, or, in a fight, the engine
 * executing one of its bridge orders (`crewId` among the settlement's `usedCrewIds`), whatever its class.
 */
export const isUtilized = (crewClass, settlement, ctx, crewId = null) =>
  (isCombat(settlement) && crewId !== null && (settlement.usedCrewIds ?? []).includes(crewId))
  || Boolean(UTILIZED_BY[crewClass]?.(settlement, ctx));

/**
 * Which side of a LOYALIST's home faction `settlement` is on: `'HOME'` when a mission is for it,
 * `'OPPOSED'` when a covert one works against it, otherwise null (also for any other quirk).
 */
export function loyalty(member, settlement) {
  if (!QUIRKS[member.quirkId]?.betrayalPenalty || !isMission(settlement)) return null;
  if (settlement.sponsorFactionId === member.homeFactionId) return 'HOME';
  return settlement.opposedFactionId && settlement.opposedFactionId === member.homeFactionId ? 'OPPOSED' : null;
}

// Why a mission moves a crew member's morale (POST /game/missions/crew-opinions).
export const MORALE_REASONS = Object.freeze({
  SKILLS_USED: 'SKILLS_USED',
  HOME_FACTION: 'HOME_FACTION',
  COVERT_WORK: 'COVERT_WORK',
  AGAINST_HOME_FACTION: 'AGAINST_HOME_FACTION',
  FACTION_STANDING: 'FACTION_STANDING',
  IDLE: 'IDLE'
});

/**
 * The morale a settlement's use of `member` moves, before the 0 to 100 limit: `{ utilized, unutilizedStreak,
 * changes, quirkEffects }`, `changes` being `[{ reason, change }]` (MORALE_REASONS) in the order they apply.
 * settleUtilization applies them and the mission crew opinions report them, so the two cannot differ.
 */
export function utilizationChanges(member, settlement, ctx, { deferred, traits }) {
  const utilized = isUtilized(member.crewClass, settlement, ctx, member.id ?? null);
  const quirk = QUIRKS[member.quirkId];
  const side = loyalty(member, settlement);
  const changes = [];
  let unutilizedStreak = 0;
  if (utilized) {
    // Resignation is recovered only through the back-pay bonus, never a free payout gain.
    if (!deferred && member.morale !== 0 && side !== 'OPPOSED') {
      changes.push(side === 'HOME'
        ? { reason: MORALE_REASONS.HOME_FACTION, change: gainAmount(member, quirk.homeMoraleGain) }
        : { reason: MORALE_REASONS.SKILLS_USED, change: gainAmount(member, MORALE_GAIN_UTILIZED_PAID) });
    }
  } else if (settlement.kind === SETTLEMENT.RESCUE) {
    unutilizedStreak = member.unutilizedStreak;
  } else {
    unutilizedStreak = member.unutilizedStreak + 1;
    const grace = UNUTILIZED_GRACE_MISSIONS + (quirk?.idleGrace ?? 0);
    if (unutilizedStreak > grace) {
      changes.push({ reason: MORALE_REASONS.IDLE, change: -lossAmount(member, quirk?.idleDecay ?? MORALE_DECAY_UNUTILIZED, traits) });
    }
  }
  const quirkEffects = [];
  if (side === 'OPPOSED') quirkEffects.push({ quirk: 'LOYALIST', effect: 'OPPOSED_FACTION', moraleLoss: quirk.betrayalPenalty });
  if (side === 'HOME') quirkEffects.push({ quirk: 'LOYALIST', effect: 'HOME_FACTION' });
  for (const { moraleLoss } of quirkEffects) {
    if (moraleLoss) changes.push({ reason: MORALE_REASONS.AGAINST_HOME_FACTION, change: -lossAmount(member, moraleLoss, traits) });
  }
  return { utilized, unutilizedStreak, changes, quirkEffects };
}

/**
 * What a settlement does to one active crew member: `{ utilized, morale, unutilizedStreak, quirkEffects? }`.
 * A utilized member resets the idle streak and, paid in full, gains MORALE_GAIN_UTILIZED_PAID (up to 100,
 * not the rested cap; a LOYALIST on a mission for its home faction gains its `homeMoraleGain` instead,
 * and none on one against it). One that was not used adds to the streak and, past the quirk's grace (LAZY
 * one more, AMBITIOUS one fewer), loses MORALE_DECAY_UNUTILIZED (AMBITIOUS 9) per settlement; a rescue
 * leaves the streak and morale of those it did not use as they were. `deferred`
 * means the pay was deferred, so a utilized member gains nothing. Whether used or not, a LOYALIST loses
 * its `betrayalPenalty` on a mission against its home faction; `quirkEffects` (only when there are any) names those
 * that applied.
 */
export function settleUtilization(member, settlement, ctx, { deferred, traits }) {
  const { utilized, unutilizedStreak, changes, quirkEffects } = utilizationChanges(member, settlement, ctx, { deferred, traits });
  const morale = changes.reduce((current, { change }) => clampMorale(current + change), member.morale);
  return { utilized, unutilizedStreak, morale, ...(quirkEffects.length > 0 && { quirkEffects }) };
}

/**
 * What a chart or cargo sale does to one active crew member, in the docking signed `dockedAtMs` (a BigInt): the
 * sales of one docking are one job for morale and the idle streak, used if any of them used the member's class, in
 * whatever order they come. `{ utilized, morale, unutilizedStreak, sale }`, `utilized` being this sale's own and
 * `sale` the columns to store on the member. The first sale of a docking settles as settleUtilization does. A later
 * one moves only what the job still owes: the first to use a member counted idle gives the idle loss back and clears
 * the streak, and the first paid one that uses them gives the gain. A member who has resigned (morale 0) gets neither.
 */
export function settleSaleJob(member, settlement, ctx, { deferred, traits, dockedAtMs }) {
  const first = settleUtilization(member, settlement, ctx, { deferred, traits });
  const { utilized } = first;
  if (member.saleDockedAtMs !== dockedAtMs) {
    return { ...first, sale: {
      saleDockedAtMs: dockedAtMs,
      saleUsed: utilized,
      saleGained: utilized && !deferred && member.morale > 0,
      saleIdleLoss: utilized ? 0 : member.morale - first.morale
    } };
  }
  const sale = { saleDockedAtMs: dockedAtMs, saleUsed: member.saleUsed, saleGained: member.saleGained, saleIdleLoss: member.saleIdleLoss };
  let { morale, unutilizedStreak } = member;
  if (utilized) {
    if (!sale.saleUsed) {
      if (morale > 0) morale = clampMorale(morale + sale.saleIdleLoss);
      unutilizedStreak = 0;
      Object.assign(sale, { saleUsed: true, saleIdleLoss: 0 });
    }
    if (!sale.saleGained && !deferred && morale > 0) {
      morale = moraleAfterGain({ ...member, morale }, MORALE_GAIN_UTILIZED_PAID);
      sale.saleGained = true;
    }
  }
  return { utilized, morale, unutilizedStreak, sale };
}

/**
 * The seniority XP a member earns from a base of `captainXp` (the XP a mission awarded the Captain to a
 * utilized member, or the engine's `seniorityXpEarned` from an expedition): the quirk's multiplier, a
 * LOYALIST's `homeXpMult` on top when `settlement` is for its home faction, and the pilot quirk among the
 * captain's `traits`.
 */
export const seniorityXpGain = (member, captainXp, settlement = {}, traits = []) =>
  Math.round(captainXp * (QUIRKS[member.quirkId]?.xpMult ?? 1) * (loyalty(member, settlement) === 'HOME' ? QUIRKS[member.quirkId].homeXpMult : 1)
    * quirkMult(traits, 'crewXpMult'));

/**
 * How a change to the pilot's standings moves one crew member's morale (Factions F6): `factionDeltas` is
 * `[{ factionId, delta }]`, the reputation each faction gained (positive) or lost (negative). Each of the
 * great factions among them adds sign(delta) * w * (loyalty - 50) / 50, w being PARTISAN_GAIN_WEIGHT for a
 * gain and PARTISAN_HARM_WEIGHT for a loss: a loyalist is glad of its faction's gain and hurt by its harm,
 * a dissenter the reverse. `cleanCovert` (a covert mission completed undetected) halves the sum; it is
 * then rounded and held to PARTISAN_MORALE_MIN..PARTISAN_MORALE_MAX. Positive is a gain, 0 no change.
 */
export function partisanMoraleDelta(member, factionDeltas, { cleanCovert = false } = {}) {
  let sum = 0;
  for (const { factionId, delta } of factionDeltas) {
    if (!CREW_LOYALTY_FACTIONS.includes(factionId) || !delta) continue;
    sum += Math.sign(delta) * (delta > 0 ? PARTISAN_GAIN_WEIGHT : PARTISAN_HARM_WEIGHT) * (loyaltyTo(member, factionId) - 50) / 50;
  }
  const scaled = cleanCovert ? sum * PARTISAN_CLEAN_COVERT_MULT : sum;
  return Math.min(PARTISAN_MORALE_MAX, Math.max(PARTISAN_MORALE_MIN, Math.round(scaled))) || 0;
}

/**
 * `member`'s morale after a signed change of `delta` (a partisan shift, or an expedition's morale change):
 * a gain like any other (the quirk's gain bonus counts), a loss like any other (the captain's traits and
 * the quirk scale it). A change of 0 changes nothing, and a member who has resigned (0) stays there.
 */
export function moraleAfterChange(member, delta, traits = []) {
  if (delta === 0 || member.morale <= 0) return member.morale;
  return clampMorale(member.morale + changeAmount(member, delta, traits));
}

/** The morale a member of `quirkId` loses on accepting a covert contract, or 0. */
export const covertAcceptPenalty = (quirkId) => QUIRKS[quirkId]?.covertAcceptPenalty ?? 0;

/**
 * What accepting a mission costs `member` when it is `covert` (covertAcceptPenalty, as its morale takes it), or 0;
 * one customs hold (`detained`) loses nothing.
 */
export function covertAcceptLoss(member, covert, traits) {
  const penalty = covert && !member.detained ? covertAcceptPenalty(member.quirkId) : 0;
  return penalty ? lossAmount(member, penalty, traits) : 0;
}

// What a crew member thinks of an offered mission, from the reasons it has (see crewOpinion).
export const CREW_OPINIONS = Object.freeze({
  LIKES: 'LIKES',
  DISLIKES: 'DISLIKES',
  MIXED: 'MIXED',
  BORED: 'BORED',
  NEUTRAL: 'NEUTRAL'
});

/**
 * The opinion `reasons` (`[{ reason, change }]`) add up to: LIKES with only gains, BORED with only IDLE, DISLIKES
 * with only losses otherwise, MIXED with both a gain and a loss (IDLE included), NEUTRAL with none.
 */
export function crewOpinion(reasons) {
  if (reasons.length === 0) return CREW_OPINIONS.NEUTRAL;
  const gains = reasons.filter(({ change }) => change > 0).length;
  if (gains === reasons.length) return CREW_OPINIONS.LIKES;
  if (gains > 0) return CREW_OPINIONS.MIXED;
  return reasons.every(({ reason }) => reason === MORALE_REASONS.IDLE) ? CREW_OPINIONS.BORED : CREW_OPINIONS.DISLIKES;
}

/**
 * What abandoning a mission sponsored by `sponsorFactionId` costs `member`, as `{ quirk, moraleLoss }`, or
 * null: a PERFECTIONIST loses its `abandonPenalty` on any mission, and a LOYALIST its `homeAbandonPenalty`
 * when the sponsor is its home faction.
 */
export function abandonPenalty(member, sponsorFactionId) {
  const quirk = QUIRKS[member.quirkId];
  if (quirk?.abandonPenalty) return { quirk: quirk.key, moraleLoss: quirk.abandonPenalty };
  if (quirk?.homeAbandonPenalty && sponsorFactionId === member.homeFactionId) {
    return { quirk: quirk.key, moraleLoss: quirk.homeAbandonPenalty };
  }
  return null;
}

/** `xp` plus `gain`, never beyond what the column holds. */
export const addSeniorityXp = (xp, gain) => Math.min(MAX_SENIORITY_XP, xp + gain);

/** The rank above `rank`, or null for a Master. */
export const nextRank = (rank) => RANKS[RANKS.indexOf(rank) + 1] ?? null;

/** What promoting `member` into the next rank costs (the quirk moves the fee), or null. */
export function promotionTerms(member, traits = []) {
  const to = nextRank(member.rank);
  if (!to) return null;
  return {
    toRank: to,
    requiredXp: CREW_TRAINING_XP_REQ[to],
    feeCredits: quirkCredits(CREW_TRAINING_FEE_CREDITS[to] * (QUIRKS[member.quirkId]?.feeMult ?? 1), traits, 'trainingFeeMult')
  };
}

/**
 * Why `member` cannot be promoted now, as `{ code, ...details }`, or null: already a Master, not enough
 * Seniority XP yet, or Mutinous or worse, who refuse.
 */
export function promotionRefusal(member) {
  const terms = promotionTerms(member);
  if (!terms) return { code: 'already_master' };
  if (member.morale < DISGRUNTLED_MORALE_THRESHOLD) return { code: 'crew_refuses_promotion', morale: member.morale };
  if (member.seniorityXp < terms.requiredXp) {
    return { code: 'insufficient_seniority_xp', requiredXp: terms.requiredXp, seniorityXp: member.seniorityXp };
  }
  return null;
}

const hasMasterChef = (crew) => crew.some((member) => member.crewClass === 'CHEF' && member.rank === 'MASTER' && effectiveMorale(member) >= NOMINAL_MORALE_THRESHOLD && !member.detained);

/** The morale shore leave and paid arrears bring the crew up to: 80, or 90 with an active Master Chef (Captain's Table). */
export const restedMoraleCap = (crew) => (hasMasterChef(crew) ? MASTER_CHEF_RESTED_MORALE_CAP : RESTED_MORALE_CAP);

/** The share of the station mission cooldown an active Doctor (at Nominal morale or better) takes off, 0 to 0.5. */
export function doctorCooldownReduction(crew) {
  return crew
    .filter((member) => member.crewClass === 'DOCTOR' && effectiveMorale(member) >= NOMINAL_MORALE_THRESHOLD && !member.detained && RANKS.includes(member.rank))
    .reduce((best, member) => Math.max(best, DOCTOR_COOLDOWN_REDUCTION[RANKS.indexOf(member.rank)]), 0);
}
