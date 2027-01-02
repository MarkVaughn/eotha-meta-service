// Every change to a pilot's balance (Player.credits) is made here, or nested in the statement that creates the pilot
// (openingLedger), so each one leaves a CreditLedger row written in the same transaction. A payout to a pilot who owes
// an assessed customs fine pays the fine first (eotha-contracts 1.57.0, "What is owed").
import { applyFinePayments, owesFines, planFinePayments, unpaidFines } from './customs-fines.js';
import { lockPilot } from './pilot-lock.js';

// Why a balance changed (CreditLedger.reason). The comment names what `referenceId` holds.
export const CREDIT_REASONS = Object.freeze({
  OPENING_BALANCE: 'OPENING_BALANCE', // written by the migration that added the ledger
  ACCOUNT_GRANT: 'ACCOUNT_GRANT',
  DEV_GRANT: 'DEV_GRANT',
  TRADE_SALE: 'TRADE_SALE', // TradeTransaction id
  CARGO_SALE: 'CARGO_SALE', // sale record nonce
  ORE_PURCHASE: 'ORE_PURCHASE', // docked receipt nonce
  EXPORT_TOLL: 'EXPORT_TOLL', // docked receipt nonce
  REFINE_FEE: 'REFINE_FEE', // docked receipt nonce
  NPC_RANSOM: 'NPC_RANSOM', // receipt nonce
  NPC_PURCHASE: 'NPC_PURCHASE', // trade record nonce
  NPC_SALE: 'NPC_SALE', // trade record nonce
  NPC_RESCUE: 'NPC_RESCUE', // reward nonce
  NPC_TIP: 'NPC_TIP', // receipt nonce
  CHART_SALE: 'CHART_SALE', // chart id
  EXPEDITION: 'EXPEDITION', // claim nonce
  MISSION: 'MISSION', // mission id
  MISSION_BRIBED: 'MISSION_BRIBED', // mission id: the payout of a completion that paid a customs bribe
  // The bribe claim's nonce (also for the rest of it a completion takes from the mission's pay), or the mission id when
  // a completion claim charged what no bribe claim had.
  CUSTOMS_BRIBE: 'CUSTOMS_BRIBE',
  COMBAT_PAY: 'COMBAT_PAY', // combat id
  COMBAT_TOW_FEE: 'COMBAT_TOW_FEE', // combat id
  COMBAT_PENALTY: 'COMBAT_PENALTY', // combat id
  COMBAT_FINE: 'COMBAT_FINE', // combat id
  PATROL_FINE: 'PATROL_FINE', // claim nonce
  CUSTOMS_FINE: 'CUSTOMS_FINE', // claim nonce
  CUSTOMS_FINE_SETTLED: 'CUSTOMS_FINE_SETTLED', // nonce of the hail or docked receipt that paid the assessed fines
  CUSTOMS_FINE_GARNISH: 'CUSTOMS_FINE_GARNISH', // nonce of the seizure claim whose assessed fine a payout paid
  BERTH_FEE: 'BERTH_FEE', // hail receipt nonce
  MINING_PERMIT: 'MINING_PERMIT', // receipt nonce
  INTEL: 'INTEL', // intel id
  OUTFIT: 'OUTFIT', // component type
  EXOTIC_WORK: 'EXOTIC_WORK', // component type
  REPAIR: 'REPAIR', // ship id
  CAPTAIN_DISCHARGE: 'CAPTAIN_DISCHARGE', // docked receipt nonce
  INN_STAY: 'INN_STAY', // station id
  SHORE_PAY: 'SHORE_PAY', // station id
  CREW_HIRE: 'CREW_HIRE', // board candidate id
  CREW_STANDBY: 'CREW_STANDBY', // crew member id
  CREW_PROMOTION: 'CREW_PROMOTION', // crew member id
  CREW_TREATMENT: 'CREW_TREATMENT', // crew member id
  CREW_ARREARS: 'CREW_ARREARS', // the crew member id when one was named
  CREW_STIPEND: 'CREW_STIPEND', // crew member id
  CREW_RESCUE: 'CREW_RESCUE', // crew member id: back pay and stipend paid to keep a resigned member
  CREW_STIPEND_REFUND: 'CREW_STIPEND_REFUND', // ship id
  ONBOARDING_REWARD: 'ONBOARDING_REWARD', // milestone claim
  MEGASTRUCTURE_ARRIVAL: 'MEGASTRUCTURE_ARRIVAL', // the structure's H3 Res 5 region
  CASINO_RACE_ENTRY: 'CASINO_RACE_ENTRY', // ticket nonce
  CASINO_RACE_PRIZE: 'CASINO_RACE_PRIZE', // ticket nonce
  CASINO_TABLE_PRIZE: 'CASINO_TABLE_PRIZE', // Long Table hand id
  CASINO_LEAVE: 'CASINO_LEAVE', // station id
  CASINO_LOAN: 'CASINO_LOAN', // station id
  CASINO_LOAN_REPAYMENT: 'CASINO_LOAN_REPAYMENT' // hail receipt or docked receipt nonce
});

/**
 * Inside transaction `tx`: adds `amount` (negative for a debit) to the pilot's balance and records it. A debit applies
 * only while the balance covers it. `where` narrows the update further (a cap, a one-time marker) and `data` sets other
 * Player columns in the same statement. Returns the balance afterwards, or null when nothing was updated. An amount of
 * 0 records nothing.
 *
 * A credit to a pilot who owes an assessed customs fine is garnished: the credit is recorded whole, then what is owed is
 * taken back out of it, oldest fine first and up to the whole credit, each as a CUSTOMS_FINE_GARNISH row. The balance
 * returned is the one after that. The pilot's lock is taken for it when the caller does not already hold it.
 */
export async function changeCredits(tx, playerId, amount, { reason, referenceId = null, where = {}, data = {} }) {
  // Asked before the balance is touched, so the lock is always taken ahead of the pilot's row.
  const garnished = amount > 0 && await owesFines(tx, playerId);
  if (garnished) await lockPilot(tx, playerId);
  const [updated] = await tx.player.updateManyAndReturn({
    where: { id: playerId, AND: [amount < 0 ? { credits: { gte: -amount } } : {}, where] },
    data: { ...data, credits: { increment: amount } },
    select: { credits: true }
  });
  if (!updated) return null;
  if (amount !== 0) {
    await tx.creditLedger.create({ data: { playerId, amount, balanceAfter: updated.credits, reason, referenceId } });
  }
  return garnished ? garnishPayout(tx, playerId, amount, updated.credits) : updated.credits;
}

// Inside `tx`, holding the pilot's lock, after `payout` credits were added and left the balance at `balance`: pays the
// pilot's unpaid fines from the payout and returns the balance that leaves. A fine paid off while its station's
// lockout still runs ends that lockout, which raises the pilot's authority revision so the engine's next projection
// overrides the lockouts of the token in force.
async function garnishPayout(tx, playerId, payout, balance, nowMs = Date.now()) {
  const payments = planFinePayments(await unpaidFines(tx, playerId), payout);
  let credits = balance;
  for (const { fine, paid } of payments) {
    [{ credits }] = await tx.player.updateManyAndReturn({
      where: { id: playerId }, data: { credits: { decrement: paid } }, select: { credits: true }
    });
    await tx.creditLedger.create({
      data: { playerId, amount: -paid, balanceAfter: credits, reason: CREDIT_REASONS.CUSTOMS_FINE_GARNISH, referenceId: fine.nonce }
    });
  }
  const { endedLockouts } = await applyFinePayments(tx, playerId, payments, nowMs);
  if (endedLockouts.length > 0) {
    await tx.player.update({ where: { id: playerId }, data: { authorityRevision: { increment: 1 } } });
  }
  return credits;
}

/** A signed record's base64 nonce as the hex a `referenceId` keeps. */
export const nonceRef = (nonce) => Buffer.from(nonce, 'base64').toString('hex');

/** The nested `creditLedger` write of a pilot created with `amount` credits, or undefined for none. */
export const openingLedger = (amount, reason) =>
  (amount > 0 ? { create: { amount, balanceAfter: amount, reason } } : undefined);
