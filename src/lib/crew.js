import { computeShipAttributes, freeBerths, hullBudget, totalSubsystemPoints } from '../config/components.js';
import {
  CLANDESTINE_BASE_BONUS_RATE,
  CREW_CAPABILITY,
  CREW_CLASSES,
  CREW_PERK,
  CREW_LEFT_MID_MISSION_MORALE_PENALTY,
  CREW_STATUS,
  MAX_ACTIVE_CREW_PER_CLASS,
  MAX_ARREARS_CREDITS,
  MAX_STANDBY_CREW,
  MAX_TOTAL_WAGE_BP,
  MORALE_DECAY_DEFERRED_PAY,
  MORALE_GAIN_RESCUE,
  NOMINAL_MORALE_THRESHOLD,
  QUIRKS,
  RANKS,
  STANDBY_TRANSFER_FEE_CREDITS,
  classEffectsView,
  berthTension,
  berthView,
  colorsMoraleShift,
  effectiveMorale,
  effectiveMoraleMult,
  effectiveWageShareBp,
  loyaltyView,
  withFlyingColors,
  crewPerk,
  engineerJuryRigSlots,
  maxActiveCrew,
  quirkView
} from '../config/crew.js';
import { MAX_REWARD_CREDITS } from '../config/missions.js';
import {
  MORALE_REASONS,
  SETTLEMENT,
  addSeniorityXp,
  changeAmount,
  covertAcceptLoss,
  crewOpinion,
  moraleAfterGain,
  moraleAfterLoss,
  shoreContactsNote,
  withoutShoreContacts,
  moraleAfterChange,
  moraleBand,
  partisanMoraleDelta,
  promotionTerms,
  seniorityXpGain,
  settleSaleJob,
  abandonPenalty,
  covertAcceptPenalty,
  isUtilized,
  settleUtilization,
  utilizationChanges
} from '../config/crew-morale.js';
import { isCovert, isLegacyRow } from './mission-offer.js';
import { missionFaction } from './reputation.js';
import { quirkMult } from '../config/pilot-quirks.js';

// Why a ship cannot take a crew member aboard, or a pilot hire one. `code` is the structured reason
// (lowercased, it is also the `error` of a refused request).
export const UNAVAILABLE = Object.freeze({
  INSUFFICIENT_FACTION_REP: 'INSUFFICIENT_FACTION_REP',
  INSUFFICIENT_CREDITS: 'INSUFFICIENT_CREDITS',
  CLASS_ALREADY_ACTIVE: 'CLASS_ALREADY_ACTIVE',
  HULL_CREW_CAP_REACHED: 'HULL_CREW_CAP_REACHED',
  INSUFFICIENT_FREE_BERTHS: 'INSUFFICIENT_FREE_BERTHS'
});

// The order a refused request reports its reasons in: what the ship cannot take at all before what
// only this crew member lacks.
export const REFUSAL_PRIORITY = Object.freeze([
  UNAVAILABLE.HULL_CREW_CAP_REACHED,
  UNAVAILABLE.INSUFFICIENT_FREE_BERTHS,
  UNAVAILABLE.CLASS_ALREADY_ACTIVE,
  UNAVAILABLE.INSUFFICIENT_FACTION_REP,
  UNAVAILABLE.INSUFFICIENT_CREDITS
]);

/** The reason to refuse with among `reasons` (non-empty): the first in REFUSAL_PRIORITY. */
export const primaryReason = (reasons) =>
  reasons.reduce((best, reason) => (REFUSAL_PRIORITY.indexOf(reason.code) < REFUSAL_PRIORITY.indexOf(best.code) ? reason : best));

// `db` is the Prisma client or an open transaction. Working active and standby crew share payouts;
// morale-zero members earn neither wages nor deferred wage arrears while awaiting resignation.
export const payrollCrewOf = async (db, playerId, ship) =>
  [...ship.crew, ...(await standbyCrewOf(db, playerId))].filter((member) => member.morale > 0);

/**
 * What stops `ship` (lockActiveShip's result) taking aboard one more crew member of `crewClass`, as
 * `{ code, label, ...details }`: a class already aboard, the hull's crew limit, no free berth.
 */
export function boardingReasons(ship, crewClass) {
  const attributes = computeShipAttributes(ship.components, ship.passengersAboard, ship.traits, ship.crew);
  const maxCrew = maxActiveCrew(attributes.hull_tier, ship.traits);
  const capacity = Math.floor(attributes.passenger_capacity);
  const reasons = [];
  if (ship.crew.filter((member) => member.crewClass === crewClass).length >= MAX_ACTIVE_CREW_PER_CLASS) {
    reasons.push({
      code: UNAVAILABLE.CLASS_ALREADY_ACTIVE,
      label: `Active ${CREW_CLASSES[crewClass].name} already aboard (max ${MAX_ACTIVE_CREW_PER_CLASS} per class: dismiss or move to standby first)`,
      crewClass
    });
  }
  if (ship.crew.length >= maxCrew) {
    reasons.push({
      code: UNAVAILABLE.HULL_CREW_CAP_REACHED,
      label: `Hull Tier ${attributes.hull_tier} crew limit reached (${ship.crew.length}/${maxCrew} active crew)`,
      maxCrew,
      activeCrew: ship.crew.length
    });
  }
  if (freeBerths(attributes) < 1) {
    reasons.push({
      code: UNAVAILABLE.INSUFFICIENT_FREE_BERTHS,
      label: `No free life support berths (${capacity}/${capacity} occupied by crew and passengers)`,
      freeBerths: 0
    });
  }
  return reasons;
}

/** The limits the crew lounge shows for `ship`: hull tier, crew slots, berths and standby. */
export function crewLimits(ship) {
  const attributes = computeShipAttributes(ship.components, ship.passengersAboard, ship.traits, ship.crew);
  return {
    hullTier: attributes.hull_tier,
    activeCrew: ship.crew.length,
    maxActiveCrew: maxActiveCrew(attributes.hull_tier, ship.traits),
    passengerCapacity: Math.floor(attributes.passenger_capacity),
    passengersAboard: attributes.passengers_aboard,
    freeBerths: freeBerths(attributes),
    maxStandbyCrew: MAX_STANDBY_CREW,
    standbyTransferFeeCredits: STANDBY_TRANSFER_FEE_CREDITS
  };
}

// `db` is the Prisma client or an open transaction. Whether the pilot holds a mission that locks its
// crew roster: leaving crew could otherwise dodge the wage share of the payout to come.
export async function holdsActiveMission(db, playerId) {
  const held = await db.playerMission.findMany({ where: { playerId } });
  return held.some((row) => !isLegacyRow(row));
}

// `db` is the Prisma client or an open transaction. `crew` with `flyingAgainstHome` set on each LOYALIST
// whose home faction is the one a covert mission its pilot holds works against: its capabilities are off
// until that mission ends.
async function markFlyingAgainstHome(db, crew) {
  const loyalists = crew.filter((member) => QUIRKS[member.quirkId]?.betrayalPenalty);
  if (loyalists.length === 0) return crew;
  const held = await db.playerMission.findMany({ where: { playerId: loyalists[0].playerId } });
  const opposed = new Set(held.filter((row) => !isLegacyRow(row)).map((row) => row.offer.opposed_faction_id).filter(Boolean));
  return crew.map((member) => (loyalists.includes(member) && opposed.has(member.homeFactionId) ? { ...member, flyingAgainstHome: true } : member));
}

// `crew` with `detained` set on each member customs still hold (`detainedUntil` in the future): they stay on
// the roster and in their berth, but their effects, capabilities and perks are off until the hold ends.
const markDetained = (crew) => {
  const nowMs = Date.now();
  return crew.map((member) => (member.detainedUntil && member.detainedUntil.getTime() > nowMs ? { ...member, detained: true } : member));
};

// `db` is the Prisma client or an open transaction. `crew` (active members) with the Flying Colors morale
// shift of the colors its pilot flies now set on each (withFlyingColors): the stored morale is untouched.
async function markFlyingColors(db, crew) {
  if (crew.length === 0) return crew;
  const player = await db.player.findUnique({ where: { id: crew[0].playerId }, select: { activeColorsFactionId: true } });
  return withFlyingColors(crew, player?.activeColorsFactionId ?? null);
}

// `db` is the Prisma client or an open transaction. The crew aboard `shipId`, in the order they were hired.
export const activeCrewOf = async (db, shipId) =>
  markFlyingColors(db, await markFlyingAgainstHome(db, markDetained(await db.crewMember.findMany({
    where: { spaceshipId: shipId, status: CREW_STATUS.ACTIVE },
    orderBy: [{ hiredAt: 'asc' }, { id: 'asc' }]
  }))));

// `db` is the Prisma client or an open transaction. The pilot's crew on standby, in the order they were hired.
export const standbyCrewOf = (db, playerId) =>
  db.crewMember.findMany({
    where: { playerId, status: CREW_STATUS.STANDBY },
    orderBy: [{ hiredAt: 'asc' }, { id: 'asc' }]
  });

// `db` is the Prisma client or an open transaction. The ids of the board candidates the pilot's roster
// (active and standby) was hired as; members hired before the id was stored have none.
export const hiredCandidateIdsOf = async (db, playerId) =>
  new Set(
    (await db.crewMember.findMany({ where: { playerId, sourceCandidateId: { not: null } }, select: { sourceCandidateId: true } }))
      .map((member) => member.sourceCandidateId)
  );

const CAPABILITY_NAMES = Object.fromEntries(Object.entries(CREW_CAPABILITY).map(([name, bit]) => [bit, name]));

// The unique capabilities of a member's class, each `{ capability, rank, unlocked, active }`: unlocked
// by rank, active while the member's morale is Nominal or better.
function capabilitiesView(member) {
  const flags = computeShipAttributes([], 0, [], [member]).crew_capability_flags;
  return (CREW_CLASSES[member.crewClass]?.capabilities ?? []).map(([bit, rank]) => ({
    capability: CAPABILITY_NAMES[bit],
    rank,
    unlocked: RANKS.indexOf(member.rank) >= RANKS.indexOf(rank),
    active: (flags & bit) !== 0
  }));
}

// Expedition trauma, as the client reads it: `traumaUntil` (ISO) and `traumaType` while the member is still
// incapacitated, both null once `traumaUntil` has passed or when they were never hurt.
function traumaView(member) {
  const hurt = member.traumaUntil != null && member.traumaUntil.getTime() > Date.now();
  return { traumaUntil: hurt ? member.traumaUntil.toISOString() : null, traumaType: hurt ? member.traumaType ?? null : null };
}

/**
 * What the client shows of a crew member; `traits` are the captain's, which move the wage share. `morale` is
 * the stored one. While the pilot flies colors that shift it (a member aboard whose loyalty to them is high
 * or low, see withFlyingColors) `effectiveMorale`, the band and the multiplier follow the shifted morale and
 * `colors` names the shift.
 */
export function crewMemberView(member, traits = []) {
  const shifted = member.colorsMoraleShift ? effectiveMorale(member) : member.morale;
  return {
    id: member.id,
    name: member.name,
    // Null on a member hired before genders were stored: the field is left out, never guessed.
    ...(member.gender && { gender: member.gender }),
    crewClass: member.crewClass,
    className: CREW_CLASSES[member.crewClass]?.name ?? member.crewClass,
    rank: member.rank,
    quirk: quirkView(member.quirkId),
    status: member.status,
    morale: member.morale,
    moraleBand: moraleBand(shifted, member.quirkId),
    moraleMult: effectiveMoraleMult(member),
    ...(member.colorsMoraleShift && { effectiveMorale: shifted, colors: { factionId: member.colorsFactionId, moraleShift: shifted - member.morale } }),
    loyalty: loyaltyView(member),
    luck: member.luck,
    seniorityXp: member.seniorityXp,
    unutilizedStreak: member.unutilizedStreak,
    unpaidArrearsCredits: member.unpaidArrearsCredits,
    pendingStipendCredits: member.pendingStipendCredits,
    ...(member.detained && { detained: true, detainedUntil: member.detainedUntil.toISOString() }),
    ...traumaView(member),
    ...(member.crewClass === 'ENGINEER' && { juryRig: {
      selectedComponentTypes: member.juryRigComponentTypes ?? [],
      slots: engineerJuryRigSlots(member),
      active: member.status === CREW_STATUS.ACTIVE && !member.detained && effectiveMorale(member) >= NOMINAL_MORALE_THRESHOLD && engineerJuryRigSlots(member) > 0
    } }),
    promotion: promotionTerms(member, traits),
    capabilities: capabilitiesView(member),
    homeFactionId: member.homeFactionId,
    hiredAtStationId: member.hiredAtStationId,
    hiredAt: member.hiredAt.toISOString(),
    effects: classEffectsView(member.crewClass, member.rank),
    baseWageShareBp: member.wageShareBp,
    effectiveWageShareBp: effectiveWageShareBp(member.wageShareBp, member.quirkId, traits)
  };
}

/**
 * Permanently removes `crewIds` from `playerId`'s roster and remembers them as departed, so an expedition claim that
 * names one can still settle. Every removal of a crew member goes through here, under the pilot's lock.
 */
export async function removeCrew(tx, playerId, crewIds) {
  await tx.departedCrew.createMany({ data: crewIds.map((crewId) => ({ crewId, playerId })) });
  await tx.crewMember.deleteMany({ where: { id: { in: crewIds }, playerId } });
}

/**
 * Splits a payout of `grossCredits` between the pilot and the active `crew` (lockActiveShip's
 * `ship.crew`, read under the pilot's lock, with the captain's `traits`). Each member takes its
 * effective wage share, rounded down; together they take at most MAX_TOTAL_WAGE_BP, each scaled down
 * in proportion when their shares would exceed it. Returns `{ grossCredits, crewShareCredits,
 * netCredits, crewPayouts }`, `crewPayouts` listing what each member took. With `deferred` the pilot
 * keeps the whole payout and the crew take nothing now: `crewShareCredits` is 0, each of `crewPayouts`
 * lists the `deferredCredits` it is owed beside a `shareCredits` of 0, and `deferredCrewShareCredits`
 * is the total owed.
 */
export function deductCrewRevenueShare(crew, traits, grossCredits, { deferred = false } = {}) {
  const shares = crew.map((member) => effectiveWageShareBp(member.wageShareBp, member.quirkId, traits));
  const totalBp = shares.reduce((sum, bp) => sum + bp, 0);
  const cappedBp = Math.min(totalBp, MAX_TOTAL_WAGE_BP);
  const crewPayouts = crew.map((member, i) => ({
    crewId: member.id,
    name: member.name,
    crewClass: member.crewClass,
    wageShareBp: shares[i],
    shareCredits: Number((BigInt(grossCredits) * BigInt(shares[i]) * BigInt(cappedBp)) / (BigInt(totalBp) * 10_000n))
  }));
  const crewShareCredits = crewPayouts.reduce((sum, payout) => sum + payout.shareCredits, 0);
  if (deferred) {
    return {
      grossCredits,
      crewShareCredits: 0,
      netCredits: grossCredits,
      deferredCrewShareCredits: crewShareCredits,
      crewPayouts: crewPayouts.map(({ shareCredits, ...payout }) => ({ ...payout, shareCredits: 0, deferredCredits: shareCredits }))
    };
  }
  return { grossCredits, crewShareCredits, netCredits: grossCredits - crewShareCredits, crewPayouts };
}

// The credits a payout of `signedCredits` is raised by, never past MAX_REWARD_CREDITS in all.
const cappedBonus = (signedCredits, bonus) => Math.max(0, Math.min(bonus, MAX_REWARD_CREDITS - signedCredits));

/**
 * The credits the active `crew`'s Quartermaster and the pilot quirk and captain skill among `traits` add to an ore
 * sale the engine signed for `signedCredits`.
 */
export const oreSaleBonusCredits = (crew, signedCredits, traits = []) =>
  cappedBonus(signedCredits, Math.round(signedCredits * (crewPerk(crew, CREW_PERK.ORE_SALE_BONUS) + quirkMult(traits, 'oreSaleMult') - 1)));

/**
 * The credits the active `crew` add to a clean covert mission whose signed offer carries
 * `cleanBonusCredits` (at CLANDESTINE_BASE_BONUS_RATE of its reward) and whose claim paid `signedCredits`:
 * the bonus is paid at the Smuggler's rate instead, and a cohesive crew (berthTension COHESION) pays it
 * BERTH_COHESION_CLANDESTINE_BONUS more, on top of the Smuggler's.
 */
export const clandestineBonusCredits = (crew, signedCredits, cleanBonusCredits) => {
  const smuggler = crewPerk(crew, CREW_PERK.CLANDESTINE_BONUS_RATE, CLANDESTINE_BASE_BONUS_RATE) / CLANDESTINE_BASE_BONUS_RATE;
  const synergy = berthTension(crew).clandestineBonus;
  return cappedBonus(signedCredits, Math.round(cleanBonusCredits * (smuggler + synergy * (1 + smuggler))));
};

// What the utilization predicates and the faction quirks read of a mission's signed offer.
export const missionSettlement = (offer) => ({
  kind: SETTLEMENT.MISSION,
  type: offer.type,
  distanceHexes: offer.distance_hexes ?? 0,
  requiredBerths: offer.required_berths ?? 0,
  covert: isCovert(offer),
  reputationChange: missionFaction(offer) ? offer.reputation_change ?? 0 : 0,
  factionId: offer.faction_id ?? '',
  sponsorFactionId: missionFaction(offer),
  opposedFactionId: offer.opposed_faction_id ?? ''
});

/**
 * Inside the transaction that accepts a mission, holding the pilot's lock: when it is `covert`, every
 * working member of the active crew aboard `shipId` with a covertAcceptPenalty (BY_THE_BOOK) loses that
 * much morale, except one customs hold (`detained`). Returns `{ crew, effects }`: the active crew as stored
 * now (for the token the caller reissues) and what happened to each member who lost morale.
 */
export async function recordCovertAcceptance(tx, shipId, traits, covert) {
  const effects = [];
  for (const member of await activeCrewOf(tx, shipId)) {
    const cost = covertAcceptLoss(member, covert, traits);
    if (!cost || member.morale <= 0) continue;
    const morale = Math.max(0, member.morale - cost);
    const bare = Math.max(0, member.morale - covertAcceptLoss(member, covert, withoutShoreContacts(traits)));
    await tx.crewMember.update({ where: { id: member.id }, data: { morale } });
    effects.push({
      ...shoreContactsNote(member.morale, morale, bare),
      crewId: member.id,
      crewClass: member.crewClass,
      moraleBefore: member.morale,
      morale,
      moraleBand: moraleBand(morale, member.quirkId),
      quirkEffects: [{ quirk: 'BY_THE_BOOK', effect: 'COVERT_ACCEPTED', moraleLoss: covertAcceptPenalty(member.quirkId) }]
    });
  }
  return { crew: await activeCrewOf(tx, shipId), effects };
}

/**
 * What each working member aboard `ship` (readActiveShip's result) thinks of the mission `offer`, as
 * `[{ crew_id, crew_class, opinion, expected_morale_change, reasons: [{ code, morale_change }] }]`: the morale
 * accepting it and completing it on time, undetected, without a bribe and paid in full would move, before the 0 to
 * 100 limit, ending at the loss that would make them resign. The amounts are the ones recordCovertAcceptance and
 * recordCrewSettlement apply. Berth friction and
 * cohesion, the same for every mission, are left out. Touches no database.
 */
export function missionCrewOpinions(ship, offer) {
  const aboard = ship.crew.filter((member) => !member.detained);
  const ctx = utilizationCtx(ship, aboard.length);
  const settlement = missionSettlement(offer);
  // The standing such a completion moves is the sponsor's alone; the crew's partisan morale reads only its sign.
  const factionDeltas = [{ factionId: settlement.sponsorFactionId, delta: settlement.reputationChange }];
  // The reasons that would apply to `member` under `traits`, and their sum.
  const forecast = (member, traits) => {
    const reasons = [];
    const covertLoss = covertAcceptLoss(member, settlement.covert, traits);
    if (covertLoss) reasons.push({ reason: MORALE_REASONS.COVERT_WORK, change: -covertLoss });
    reasons.push(...utilizationChanges(member, settlement, ctx, { deferred: false, traits }).changes);
    const partisan = changeAmount(member, partisanMoraleDelta(member, factionDeltas, { cleanCovert: settlement.covert }), traits);
    if (partisan) reasons.push({ reason: MORALE_REASONS.FACTION_STANDING, change: partisan });
    let morale = member.morale;
    const applied = reasons.filter(({ change }) => {
      if (morale <= 0) return false;
      morale += change;
      return true;
    });
    return { applied, sum: applied.reduce((sum, { change }) => sum + change, 0) };
  };
  return aboard.filter((member) => member.morale > 0).map((member) => {
    const { applied, sum } = forecast(member, ship.traits);
    return {
      crew_id: member.id,
      crew_class: member.crewClass,
      opinion: crewOpinion(applied),
      expected_morale_change: sum,
      ...shoreContactsNote(0, sum, forecast(member, withoutShoreContacts(ship.traits)).sum),
      reasons: applied.map(({ reason, change }) => ({ code: reason, morale_change: change }))
    };
  });
}

/**
 * Inside the transaction that abandons a mission sponsored by `sponsorFactionId`, holding the pilot's
 * lock and after the mission is gone: every working member of the active crew aboard `shipId` loses the
 * morale its quirk costs on an abandon (see abandonPenalty), except one customs hold (`detained`).
 * Returns `{ crew, effects }` as recordCovertAcceptance does.
 */
export async function recordCrewAbandonment(tx, shipId, traits, sponsorFactionId) {
  const effects = [];
  for (const member of await activeCrewOf(tx, shipId)) {
    const penalty = abandonPenalty(member, sponsorFactionId);
    if (!penalty || member.morale <= 0 || member.detained) continue;
    const morale = moraleAfterLoss(member, penalty.moraleLoss, traits);
    const bare = moraleAfterLoss(member, penalty.moraleLoss, withoutShoreContacts(traits));
    await tx.crewMember.update({ where: { id: member.id }, data: { morale } });
    effects.push({
      ...shoreContactsNote(member.morale, morale, bare),
      crewId: member.id,
      crewClass: member.crewClass,
      moraleBefore: member.morale,
      morale,
      moraleBand: moraleBand(morale, member.quirkId),
      quirkEffects: [{ quirk: penalty.quirk, effect: 'MISSION_ABANDONED', moraleLoss: penalty.moraleLoss }]
    });
  }
  return { crew: await activeCrewOf(tx, shipId), effects };
}

/**
 * Inside the transaction that stands a crew member down to Harbor Standby or dismisses one while the
 * pilot holds a mission, holding the pilot's lock and after the member has left: every working member
 * still aboard `shipId` loses CREW_LEFT_MID_MISSION_MORALE_PENALTY morale, except one customs hold
 * (`detained`), and so does the member stood down (`standbyMemberId`; a dismissed member is gone).
 * Returns `{ crew, effects }` as recordCovertAcceptance does.
 */
export async function recordCrewLeftMidMission(tx, shipId, traits, standbyMemberId = null) {
  const effects = [];
  const standingBy = standbyMemberId ? await tx.crewMember.findUnique({ where: { id: standbyMemberId } }) : null;
  for (const member of [...(await activeCrewOf(tx, shipId)), ...(standingBy ? [standingBy] : [])]) {
    if (member.morale <= 0 || member.detained) continue;
    const morale = moraleAfterLoss(member, CREW_LEFT_MID_MISSION_MORALE_PENALTY, traits);
    const bare = moraleAfterLoss(member, CREW_LEFT_MID_MISSION_MORALE_PENALTY, withoutShoreContacts(traits));
    await tx.crewMember.update({ where: { id: member.id }, data: { morale } });
    effects.push({
      ...shoreContactsNote(member.morale, morale, bare),
      crewId: member.id,
      crewClass: member.crewClass,
      moraleBefore: member.morale,
      morale,
      moraleBand: moraleBand(morale, member.quirkId),
      moraleLoss: member.morale - morale
    });
  }
  return { crew: await activeCrewOf(tx, shipId), effects };
}

// What the utilization predicates read of `ship` (lockActiveShip's result) with `activeCrew` members aboard.
function utilizationCtx(ship, activeCrew) {
  const attributes = computeShipAttributes(ship.components, ship.passengersAboard, ship.traits, ship.crew);
  return {
    weaponsTier: ship.components.find((c) => c.type === 'WEAPONS')?.tier ?? 0,
    subsystemUse: totalSubsystemPoints(ship.components) / hullBudget(attributes.hull_tier, ship.traits),
    activeCrew
  };
}

/**
 * Inside the transaction settling a fight that paid nothing, holding the pilot's lock: the crew aboard `ship`
 * (lockActiveShip's result) whom the fight `settlement` (`{ kind: SETTLEMENT.COMBAT, usedCrewIds }`) utilized (see
 * isUtilized) reset their idle streak and earn `crewXp` seniority XP (seniorityXpGain). Nothing else moves: an unpaid
 * fight is not a payout, so no one gains morale for it and no one idle counts it as a missed settlement. Returns
 * `{ crew, effects }` as recordCrewSettlement does.
 */
export async function recordCombatDuty(tx, ship, settlement, crewXp) {
  const working = ship.crew.filter((member) => !member.detained && member.morale > 0);
  const ctx = utilizationCtx(ship, working.length);
  const effects = [];
  for (const member of working) {
    if (!isUtilized(member.crewClass, settlement, ctx, member.id)) continue;
    const seniorityXp = crewXp > 0 ? addSeniorityXp(member.seniorityXp, seniorityXpGain(member, crewXp, settlement, ship.traits)) : member.seniorityXp;
    if (seniorityXp === member.seniorityXp && member.unutilizedStreak === 0) continue;
    await tx.crewMember.update({ where: { id: member.id }, data: { seniorityXp, unutilizedStreak: 0 } });
    effects.push({
      crewId: member.id,
      crewClass: member.crewClass,
      moraleBefore: member.morale,
      morale: member.morale,
      moraleBand: moraleBand(member.morale, member.quirkId),
      utilized: true,
      unutilizedStreak: 0,
      seniorityXpGained: seniorityXp - member.seniorityXp
    });
  }
  return { crew: await activeCrewOf(tx, ship.id), effects };
}

/**
 * Inside the transaction first settling a rescue reward, paid in credits or a gift, holding the pilot's lock: every
 * working crew member aboard `ship` (morale above zero, not held by customs) gains MORALE_GAIN_RESCUE morale.
 * `settled` is what recordCrewSettlement did for a reward paid in credits (`ship.crew` as it left them): a member
 * in it keeps its entry, with the morale after both. Returns `{ crew, effects }` as recordCrewSettlement does.
 */
export async function recordRescueGratitude(tx, ship, settled = []) {
  const effects = new Map(settled.map((effect) => [effect.crewId, effect]));
  for (const member of ship.crew) {
    if (member.detained || member.morale <= 0) continue;
    const morale = moraleAfterGain(member, MORALE_GAIN_RESCUE);
    if (morale === member.morale) continue;
    await tx.crewMember.update({ where: { id: member.id }, data: { morale } });
    effects.set(member.id, {
      crewId: member.id,
      crewClass: member.crewClass,
      moraleBefore: member.morale,
      ...effects.get(member.id),
      morale,
      moraleBand: moraleBand(morale, member.quirkId)
    });
  }
  return { crew: await activeCrewOf(tx, ship.id), effects: [...effects.values()] };
}

/**
 * Inside the settlement transaction, holding the pilot's lock: records what `settlement` (a mission,
 * ore sale, chart sale or paid fight) does to the crew. Each active member of `ship.crew` is checked against its
 * class's utilization predicate: a utilized one resets its idle streak, gains morale if the pay was
 * not deferred and, when a mission awarded the Captain `captainXp`, the same seniority XP; an idle one
 * counts a missed settlement and loses morale past its grace (never on a rescue). When the pay was `deferred`, every
 * member of `payroll` goes into arrears for its cut (`payout.crewPayouts`) and loses
 * MORALE_DECAY_DEFERRED_PAY morale. A mission settlement also applies the faction quirks (see
 * settleUtilization and seniorityXpGain), the partisan shift of the standing changes it made
 * (`factionDeltas`, `[{ factionId, delta }]`; halved when `cleanCovert`, see partisanMoraleDelta) and the
 * berth of the crew aboard: mess-hall friction (`berthFriction`) or cohesion (`berthCohesion`), see
 * berthTension. Returns `{ crew, effects }`: the active crew as stored now (for the
 * token the caller reissues) and what happened to each member who changed.
 *
 * A chart or cargo sale made in a docking passes its `saleDockedAtMs`: the sales of that docking are then one job
 * for morale and the idle streak (settleSaleJob), while arrears and the loss for deferred pay stay per sale.
 */
export async function recordCrewSettlement(tx, ship, payroll, { settlement, payout, deferred, captainXp = 0, factionDeltas = [], cleanCovert = false, saleDockedAtMs = null }) {
  // Preserve the payout time across dock consumption; a stale/pre-leg payout cannot waive a new leg.
  const lastCrewPayoutAtMs = BigInt(Date.now());
  await tx.spaceship.update({ where: { id: ship.id }, data: { crewPayoutSinceDock: true, lastCrewPayoutAtMs } });
  Object.assign(ship, { crewPayoutSinceDock: true, lastCrewPayoutAtMs });
  if (payroll.length === 0) return { crew: ship.crew, effects: [] };
  // A member customs hold is not aboard to be utilised or to learn from the mission.
  const aboard = new Set(ship.crew.filter((member) => !member.detained).map((member) => member.id));
  const ctx = utilizationCtx(ship, aboard.size);
  const owed = new Map(payout.crewPayouts.map((entry) => [entry.crewId, entry.deferredCredits ?? 0]));
  const isMissionSettlement = settlement.kind === SETTLEMENT.MISSION;
  const berth = isMissionSettlement ? berthTension(ship.crew) : null;
  const effects = [];
  // Each member's morale as it would be without Shore Contacts.
  const bareTraits = withoutShoreContacts(ship.traits);
  const bareMorale = new Map();
  const settle = (member, traits) => (saleDockedAtMs == null
    ? settleUtilization(member, settlement, ctx, { deferred, traits })
    : settleSaleJob(member, settlement, ctx, { deferred, traits, dockedAtMs: saleDockedAtMs }));
  for (const member of payroll) {
    let { morale, unutilizedStreak, seniorityXp, unpaidArrearsCredits } = member;
    let bare = morale;
    const effect = { crewId: member.id, crewClass: member.crewClass, moraleBefore: morale };
    let sale = {};
    if (aboard.has(member.id)) {
      const used = settle(member, ship.traits);
      ({ morale, unutilizedStreak } = used);
      bare = settle(member, bareTraits).morale;
      sale = used.sale ?? {};
      effect.utilized = used.utilized;
      effect.unutilizedStreak = unutilizedStreak;
      if (used.quirkEffects) effect.quirkEffects = used.quirkEffects;
      if (used.utilized && captainXp > 0) {
        seniorityXp = addSeniorityXp(seniorityXp, seniorityXpGain(member, captainXp, settlement, ship.traits));
        effect.seniorityXpGained = seniorityXp - member.seniorityXp;
      }
    }
    if (isMissionSettlement && aboard.has(member.id) && morale > 0) {
      const partisan = partisanMoraleDelta(member, factionDeltas, { cleanCovert });
      if (partisan !== 0) {
        morale = moraleAfterChange({ ...member, morale }, partisan, ship.traits);
        effect.partisanMoraleDelta = partisan;
        bare = moraleAfterChange({ ...member, morale: bare }, partisan, bareTraits);
      }
      if (berth.moraleHit > 0 && morale > 0) {
        morale = moraleAfterLoss({ ...member, morale }, berth.moraleHit, ship.traits);
        effect.berthFriction = { averageTension: Math.round(berth.averageTension * 10) / 10, moraleLoss: berth.moraleHit, mitigated: berth.chefOrDoctorAboard };
        if (bare > 0) bare = moraleAfterLoss({ ...member, morale: bare }, berth.moraleHit, bareTraits);
      } else if (berth.moraleRecovery > 0 && morale > 0) {
        morale = moraleAfterGain({ ...member, morale }, berth.moraleRecovery);
        effect.berthCohesion = { averageTension: Math.round(berth.averageTension * 10) / 10, moraleGain: berth.moraleRecovery };
        if (bare > 0) bare = moraleAfterGain({ ...member, morale: bare }, berth.moraleRecovery);
      }
    }
    const deferredCredits = deferred ? owed.get(member.id) ?? 0 : 0;
    if (deferred) {
      morale = moraleAfterLoss({ ...member, morale }, MORALE_DECAY_DEFERRED_PAY, ship.traits);
      bare = moraleAfterLoss({ ...member, morale: bare }, MORALE_DECAY_DEFERRED_PAY, bareTraits);
      unpaidArrearsCredits = Math.min(MAX_ARREARS_CREDITS, unpaidArrearsCredits + deferredCredits);
      effect.deferredCredits = deferredCredits;
      effect.unpaidArrearsCredits = unpaidArrearsCredits;
    }
    const moved = morale !== member.morale || unutilizedStreak !== member.unutilizedStreak || seniorityXp !== member.seniorityXp
      || unpaidArrearsCredits !== member.unpaidArrearsCredits;
    bareMorale.set(member.id, bare);
    // What the docking's sales have counted is stored even when this sale moved nothing.
    if (!moved && Object.entries(sale).every(([column, value]) => member[column] === value)) continue;
    await tx.crewMember.update({ where: { id: member.id }, data: { morale, unutilizedStreak, seniorityXp, unpaidArrearsCredits, ...sale } });
    if (!moved) continue;
    effects.push({ ...effect, ...shoreContactsNote(member.morale, morale, bare), morale, moraleBand: moraleBand(morale, member.quirkId) });
  }
  return { crew: await activeCrewOf(tx, ship.id), effects, bare: bareMorale };
}
