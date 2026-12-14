// Every change to a pilot's balance (Player.credits) is made here, or nested in the statement that creates the pilot
// (openingLedger), so each one leaves a CreditLedger row written in the same transaction. tests/credit-ledger.test.js
// refuses a balance write anywhere else in src.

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
  CHART_SALE: 'CHART_SALE', // chart id
  EXPEDITION: 'EXPEDITION', // claim nonce
  MISSION: 'MISSION', // mission id
  MISSION_BRIBED: 'MISSION_BRIBED', // mission id; the amount is the payout less the bribe
  COMBAT_PAY: 'COMBAT_PAY', // combat id
  COMBAT_TOW_FEE: 'COMBAT_TOW_FEE', // combat id
  COMBAT_PENALTY: 'COMBAT_PENALTY', // combat id
  COMBAT_FINE: 'COMBAT_FINE', // combat id
  PATROL_FINE: 'PATROL_FINE', // claim nonce
  CUSTOMS_FINE: 'CUSTOMS_FINE', // claim nonce
  BERTH_FEE: 'BERTH_FEE', // hail receipt nonce
  MINING_PERMIT: 'MINING_PERMIT', // receipt nonce
  INTEL: 'INTEL', // intel id
  OUTFIT: 'OUTFIT', // component type
  REPAIR: 'REPAIR', // ship id
  CAPTAIN_DISCHARGE: 'CAPTAIN_DISCHARGE', // docked receipt nonce
  INN_STAY: 'INN_STAY', // station id
  CREW_HIRE: 'CREW_HIRE', // board candidate id
  CREW_STANDBY: 'CREW_STANDBY', // crew member id
  CREW_PROMOTION: 'CREW_PROMOTION', // crew member id
  CREW_TREATMENT: 'CREW_TREATMENT', // crew member id
  CREW_ARREARS: 'CREW_ARREARS', // the crew member id when one was named
  CREW_STIPEND: 'CREW_STIPEND', // crew member id
  CREW_RESCUE: 'CREW_RESCUE', // crew member id: back pay and stipend paid to keep a resigned member
  CREW_STIPEND_REFUND: 'CREW_STIPEND_REFUND', // ship id
  ONBOARDING_REWARD: 'ONBOARDING_REWARD' // milestone claim
});

/**
 * Inside transaction `tx`: adds `amount` (negative for a debit) to the pilot's balance and records it. A debit applies
 * only while the balance covers it. `where` narrows the update further (a cap, a one-time marker) and `data` sets other
 * Player columns in the same statement. Returns the balance afterwards, or null when nothing was updated. An amount of
 * 0 records nothing.
 */
export async function changeCredits(tx, playerId, amount, { reason, referenceId = null, where = {}, data = {} }) {
  const [updated] = await tx.player.updateManyAndReturn({
    where: { id: playerId, AND: [amount < 0 ? { credits: { gte: -amount } } : {}, where] },
    data: { ...data, credits: { increment: amount } },
    select: { credits: true }
  });
  if (!updated) return null;
  if (amount !== 0) {
    await tx.creditLedger.create({ data: { playerId, amount, balanceAfter: updated.credits, reason, referenceId } });
  }
  return updated.credits;
}

/** A signed record's base64 nonce as the hex a `referenceId` keeps. */
export const nonceRef = (nonce) => Buffer.from(nonce, 'base64').toString('hex');

/** The nested `creditLedger` write of a pilot created with `amount` credits, or undefined for none. */
export const openingLedger = (amount, reason) =>
  (amount > 0 ? { create: { amount, balanceAfter: amount, reason } } : undefined);
