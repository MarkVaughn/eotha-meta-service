// The casino ringworld's money and records (eotha-contracts 1.87.0; src/config/casino.js): the terms, the day's prizes,
// the race, grand leave and the house's loan. Every function that writes runs inside a transaction holding the pilot's
// lock, so a repeated or parallel request settles one ticket once, never passes the day's prize limit, takes one leave a
// day and holds one loan. A refusal is thrown as CasinoRefusal, which rolls the whole transaction back: only an OK
// changes anything. The routes are src/routes/game/casino.js.
import { randomBytes } from 'node:crypto';
import {
  CASINO_DAILY_PRIZE_LIMIT_CREDITS, CASINO_DAY_MS, CASINO_DOCKING_FEE_CREDITS, CASINO_LEAVE_PRICE_PER_CREW_CREDITS,
  CASINO_LOAN_CREDITS, CASINO_LOAN_TERM_MS, CASINO_RACE_ENTRY_CREDITS, CASINO_RACE_PRIZE_CREDITS, CASINO_RACE_TARGET_MS,
  CASINO_TICKET_SKEW_MS, CASINO_TICKET_TTL_MS
} from '../config/casino.js';
import { MAX_CREW_MORALE } from '../config/crew.js';
import { MAX_REWARD_CREDITS } from '../config/missions.js';
import { CasinoRaceOutcome } from './contracts/penalty/eotha/rtse/v1/megastructure.js';
import { recordCrewDock } from './crew-docking.js';
import { activeCrewOf } from './crew.js';
import { CREDIT_REASONS, changeCredits } from './credits.js';
import { lockActiveShip } from './ship.js';

export const CASINO_RESULT = Object.freeze(Object.fromEntries([
  'OK', 'INSUFFICIENT_CREDITS', 'DAILY_PRIZE_LIMIT', 'LEAVE_USED', 'LEAVE_NOT_NEEDED', 'LOAN_OUTSTANDING', 'NO_LOAN', 'REJECTED'
].map((name) => [name, `CASINO_SERVICE_RESULT_${name}`])));

export class CasinoRefusal extends Error {
  constructor(result) {
    super(result);
    this.result = result;
  }
}

/** The day `ms` falls in: a UTC calendar day of this service's clock, counted from the epoch. */
export const casinoDayOf = (ms) => Math.floor(ms / CASINO_DAY_MS);

// A credit that would pass the highest balance a pilot can hold is refused.
async function credit(tx, playerId, amount, reason, referenceId) {
  const balance = await changeCredits(tx, playerId, amount, {
    reason, referenceId, where: { credits: { lte: MAX_REWARD_CREDITS - amount } }
  });
  if (balance === null) throw new CasinoRefusal(CASINO_RESULT.REJECTED);
}

async function debit(tx, playerId, amount, reason, referenceId) {
  if (await changeCredits(tx, playerId, -amount, { reason, referenceId }) === null) {
    throw new CasinoRefusal(CASINO_RESULT.INSUFFICIENT_CREDITS);
  }
}

// --- The day's prizes ------------------------------------------------------------------------------------

// The one record of what the house has paid a pilot in a day, shared by every game of the house.
const prizesPaid = async (db, playerId, day) =>
  (await db.casinoPrizeDay.findUnique({ where: { playerId_day: { playerId, day } } }))?.paidCredits ?? 0;

// Inside `tx`, holding the pilot's lock: pays as much of `prize` as the day has left, less `reserved`, and the balance
// can still hold, and returns it.
async function payPrize(tx, playerId, day, prize, referenceId, { reason = CREDIT_REASONS.CASINO_RACE_PRIZE, reserved = 0 } = {}) {
  const left = CASINO_DAILY_PRIZE_LIMIT_CREDITS - await prizesPaid(tx, playerId, day) - reserved;
  const { credits } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
  const paid = Math.max(0, Math.min(prize, left, MAX_REWARD_CREDITS - credits));
  if (paid === 0) return 0;
  await tx.casinoPrizeDay.upsert({
    where: { playerId_day: { playerId, day } },
    create: { playerId, day, paidCredits: paid },
    update: { paidCredits: { increment: paid } }
  });
  await credit(tx, playerId, paid, reason, referenceId);
  return paid;
}

// The prizes of the race tickets still running at `nowMs`, of those sold before `issuedBeforeMs`. A run is asked for
// before its ticket expires and ends within the target time, so a ticket older than that ran out.
async function runningPrizes(db, playerId, nowMs, issuedBeforeMs) {
  const running = await db.casinoRaceTicket.aggregate({
    _sum: { prizeCredits: true },
    where: {
      playerId,
      settledAt: null,
      expiresAt: { gte: new Date(nowMs - CASINO_RACE_TARGET_MS - CASINO_TICKET_SKEW_MS) },
      ...(issuedBeforeMs !== undefined && { issuedAt: { lt: new Date(issuedBeforeMs) } })
    }
  });
  return running._sum.prizeCredits ?? 0;
}

/** `db` is the Prisma client or an open transaction. What a prize of the card table could be paid at `nowMs`. */
export async function tablePrizeLeft(db, playerId, nowMs) {
  const held = await prizesPaid(db, playerId, casinoDayOf(nowMs)) + await runningPrizes(db, playerId, nowMs);
  return Math.max(0, CASINO_DAILY_PRIZE_LIMIT_CREDITS - held);
}

/**
 * Inside `tx`, holding the pilot's lock: pays a prize of the card table for the hand `handId` that ended on `day`, held to
 * what that day has left less the prizes of race tickets still running, so the free table never cuts a race that cost a
 * fee. Returns what was paid.
 */
export async function payTablePrize(tx, playerId, day, prize, nowMs, handId) {
  const reserved = await runningPrizes(tx, playerId, nowMs, (day + 1) * CASINO_DAY_MS);
  return payPrize(tx, playerId, day, prize, handId, { reason: CREDIT_REASONS.CASINO_TABLE_PRIZE, reserved });
}

// --- The race --------------------------------------------------------------------------------------------

/**
 * Inside `tx`, holding the pilot's lock: sells a ticket for one run at the casino of the docked `receipt` and charges its
 * entry fee. A pilot who holds a ticket of that casino that is neither settled nor expired gets it again and is charged
 * nothing. None is sold while the day's paid prizes, those of the tickets still running and one more would pass the
 * limit. Returns `{ row, charged }`, `row` the CasinoRaceTicket.
 */
export async function sellRaceTicket(tx, playerId, receipt, nowMs) {
  const good = await tx.casinoRaceTicket.findFirst({
    where: { playerId, stationId: receipt.dockedEntityId, settledAt: null, expiresAt: { gt: new Date(nowMs) } },
    orderBy: { issuedAt: 'desc' }
  });
  if (good) return { row: good, charged: 0 };
  const held = await prizesPaid(tx, playerId, casinoDayOf(nowMs)) + await runningPrizes(tx, playerId, nowMs);
  if (held + CASINO_RACE_PRIZE_CREDITS > CASINO_DAILY_PRIZE_LIMIT_CREDITS) throw new CasinoRefusal(CASINO_RESULT.DAILY_PRIZE_LIMIT);
  const nonce = randomBytes(16);
  await debit(tx, playerId, CASINO_RACE_ENTRY_CREDITS, CREDIT_REASONS.CASINO_RACE_ENTRY, nonce.toString('hex'));
  const row = await tx.casinoRaceTicket.create({
    data: {
      playerId,
      nonce,
      stationId: receipt.dockedEntityId,
      systemH3: receipt.systemH3,
      entryFeeCredits: CASINO_RACE_ENTRY_CREDITS,
      prizeCredits: CASINO_RACE_PRIZE_CREDITS,
      targetMs: CASINO_RACE_TARGET_MS,
      issuedAt: new Date(nowMs),
      expiresAt: new Date(nowMs + CASINO_TICKET_TTL_MS)
    }
  });
  return { row, charged: row.entryFeeCredits };
}

/**
 * Inside `tx`, holding the pilot's lock: settles the ticket of the verified end of run `claim` (raceClaimFrom), once. A
 * won run is paid the prize of this service's own ticket, up to what the day it finished in has left. Returns the prize
 * the ticket paid, now or when it was first settled.
 */
export async function settleRace(tx, playerId, claim) {
  const ticket = await tx.casinoRaceTicket.findUnique({ where: { nonce: claim.ticketNonce } });
  if (!ticket || ticket.playerId !== playerId || ticket.stationId !== claim.stationEntityId) {
    throw new CasinoRefusal(CASINO_RESULT.REJECTED);
  }
  if (ticket.settledAt !== null) return ticket.paidCredits;
  const paid = claim.outcome === CasinoRaceOutcome.CASINO_RACE_OUTCOME_WON
    ? await payPrize(tx, playerId, casinoDayOf(claim.finishedAtMs), ticket.prizeCredits, claim.ticketNonce.toString('hex'))
    : 0;
  await tx.casinoRaceTicket.update({
    where: { id: ticket.id }, data: { settledAt: new Date(), outcome: claim.outcome, paidCredits: paid }
  });
  return paid;
}

// --- Grand leave -----------------------------------------------------------------------------------------

// The crew aboard grand leave lifts: below full morale, and neither held by customs nor resigned, as for shore pay.
const leaveCrew = (crew) => crew.filter((member) => !member.detained && member.morale > 0 && member.morale < MAX_CREW_MORALE);

const leaveUsed = (state, nowMs, dockedAtMs) => state?.leaveDay === casinoDayOf(nowMs)
  || (dockedAtMs !== undefined && state?.leaveDockedAtMs === BigInt(dockedAtMs));

/**
 * Inside `tx`: grand leave for the crew aboard, bought docked at the casino of `receipt`, once a docking and once a day.
 * The docking is recorded first, as for any paid leave. Returns `{ charged, docking }`.
 */
export async function takeGrandLeave(tx, user, receipt, nowMs) {
  const playerId = user.sub;
  const ship = await lockActiveShip(tx, user);
  const state = await tx.casinoPilot.findUnique({ where: { playerId } });
  if (leaveUsed(state, nowMs, receipt.dockedAtMs)) throw new CasinoRefusal(CASINO_RESULT.LEAVE_USED);
  const dock = await recordCrewDock(tx, ship, receipt);
  const members = leaveCrew(dock.ship.crew);
  if (members.length === 0) throw new CasinoRefusal(CASINO_RESULT.LEAVE_NOT_NEEDED);
  const charged = members.length * CASINO_LEAVE_PRICE_PER_CREW_CREDITS;
  await debit(tx, playerId, charged, CREDIT_REASONS.CASINO_LEAVE, receipt.dockedEntityId);
  await tx.crewMember.updateMany({ where: { id: { in: members.map((member) => member.id) } }, data: { morale: MAX_CREW_MORALE } });
  const used = { leaveDay: casinoDayOf(nowMs), leaveDockedAtMs: BigInt(receipt.dockedAtMs) };
  await tx.casinoPilot.upsert({ where: { playerId }, create: { playerId, ...used }, update: used });
  return { charged, docking: dock.docking };
}

// --- The house's loan ------------------------------------------------------------------------------------

/** `db` is the Prisma client or an open transaction. Whether the pilot's loan is past due at `nowMs`. */
export async function loanOverdue(db, playerId, nowMs) {
  const loan = await db.casinoLoan.findUnique({ where: { playerId }, select: { dueAt: true } });
  return Boolean(loan) && loan.dueAt.getTime() < nowMs;
}

/** Inside `tx`, holding the pilot's lock: lends the house's loan, taken at the desk of the casino of `receipt`. */
export async function takeLoan(tx, playerId, receipt, nowMs) {
  if (await tx.casinoLoan.findUnique({ where: { playerId } })) throw new CasinoRefusal(CASINO_RESULT.LOAN_OUTSTANDING);
  await tx.casinoLoan.create({
    data: { playerId, amountCredits: CASINO_LOAN_CREDITS, takenAt: new Date(nowMs), dueAt: new Date(nowMs + CASINO_LOAN_TERM_MS) }
  });
  await credit(tx, playerId, CASINO_LOAN_CREDITS, CREDIT_REASONS.CASINO_LOAN, receipt.dockedEntityId);
  return CASINO_LOAN_CREDITS;
}

/**
 * Inside `tx`, holding the pilot's lock: repays the whole loan. `hailNonce` (hex) is the nonce of the hail receipt that
 * pays from outside, used once, or null at the desk. Returns what was charged.
 */
export async function repayLoan(tx, playerId, { hailNonce, referenceId }) {
  const loan = await tx.casinoLoan.findUnique({ where: { playerId } });
  if (!loan) throw new CasinoRefusal(CASINO_RESULT.NO_LOAN);
  if (hailNonce !== null) {
    const used = await tx.casinoLoanHail.findUnique({ where: { playerId_nonce: { playerId, nonce: hailNonce } } });
    if (used) throw new CasinoRefusal(CASINO_RESULT.REJECTED);
    await tx.casinoLoanHail.create({ data: { playerId, nonce: hailNonce } });
  }
  await debit(tx, playerId, loan.amountCredits, CREDIT_REASONS.CASINO_LOAN_REPAYMENT, referenceId);
  await tx.casinoLoan.delete({ where: { playerId } });
  return loan.amountCredits;
}

// --- The collector ---------------------------------------------------------------------------------------

/** Inside `tx`, holding the pilot's lock: keeps the latest time the collector reached the ship. */
export async function recordCollectorVisit(tx, playerId, atMs) {
  const state = await tx.casinoPilot.findUnique({ where: { playerId }, select: { collectorCameAtMs: true } });
  const at = BigInt(atMs);
  if (state?.collectorCameAtMs != null && state.collectorCameAtMs >= at) return;
  await tx.casinoPilot.upsert({ where: { playerId }, create: { playerId, collectorCameAtMs: at }, update: { collectorCameAtMs: at } });
}

// --- The terms -------------------------------------------------------------------------------------------

/** `db` is the Prisma client or an open transaction. `CasinoTerms` for the pilot at `nowMs`, snake_case. */
export async function casinoTerms(db, playerId, nowMs) {
  const day = casinoDayOf(nowMs);
  const loan = await db.casinoLoan.findUnique({ where: { playerId } });
  const state = await db.casinoPilot.findUnique({ where: { playerId } });
  const ship = await db.spaceship.findFirst({ where: { playerId, active: true }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  const crew = ship ? await activeCrewOf(db, ship.id) : [];
  return {
    docking_fee_credits: CASINO_DOCKING_FEE_CREDITS,
    race_entry_credits: CASINO_RACE_ENTRY_CREDITS,
    race_prize_credits: CASINO_RACE_PRIZE_CREDITS,
    race_target_ms: CASINO_RACE_TARGET_MS,
    daily_prize_limit_credits: CASINO_DAILY_PRIZE_LIMIT_CREDITS,
    daily_prize_paid_credits: await prizesPaid(db, playerId, day),
    day_resets_at_ms: (day + 1) * CASINO_DAY_MS,
    leave_price_per_crew_credits: CASINO_LEAVE_PRICE_PER_CREW_CREDITS,
    leave_crew_count: leaveCrew(crew).length,
    leave_used_today: leaveUsed(state, nowMs),
    loan_amount_credits: CASINO_LOAN_CREDITS,
    loan_term_ms: CASINO_LOAN_TERM_MS,
    ...(loan && {
      loan: { amount_credits: loan.amountCredits, taken_at_ms: loan.takenAt.getTime(), due_at_ms: loan.dueAt.getTime() }
    })
  };
}
