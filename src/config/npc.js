// Credit ransoms and merchant trade (eotha-contracts 1.27.0), rescue rewards (1.35.0) and merchant tips (1.67.0).

// How long after the engine signs a ransom receipt or a purchase record it may still be debited: the record's
// `expires_at_ms` is `issued_at_ms` plus this, and a record stating anything else is not one the contract allows.
export const NPC_PAYMENT_WINDOW_MS = 20_000;

// The same window for a merchant tip's receipt, which the contract sets longer.
export const NPC_TIP_PAYMENT_WINDOW_MS = 120_000;

// NpcTradeSide.
export const NPC_TRADE_SIDE = Object.freeze({ BUY: 1, SELL: 2 });

// NpcSettlementKind, as a voucher signs it.
export const NPC_SETTLEMENT_KIND = Object.freeze({ RANSOM: 1, PURCHASE: 2, TIP: 3 });

// `NpcSettlement.kind` of a stored row. A sale and a rescue reward have no voucher.
export const NPC_SETTLEMENT = Object.freeze({
  RANSOM: 'RANSOM', PURCHASE: 'PURCHASE', SALE: 'SALE', RESCUE: 'RESCUE', TIP: 'TIP'
});
