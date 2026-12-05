// Rescue rewards (eotha-contracts 1.35.0, "Rescue outcomes"). The engine signs what a repaired merchant's crew gives
// its rescuer (`NpcRescueReward`: credits, or a gift of trade goods that the forced cargo manifest loads); this service
// pays the credits and derives the captain XP and standing below from the signed `merchant_hull_tier` and
// `merchant_faction`. Nothing here prices the gift: trade goods are sold later at a station, priced by the engine from
// `commodities.json` (`TRADE_GOODS`).

// Captain XP for rescuing a merchant of each hull tier. A tier not listed (the contract allows 1 to 3) is no reward
// this service settles.
export const RESCUE_CAPTAIN_XP = Object.freeze({ 1: 40, 2: 60, 3: 80 });

// Standing gained with the faction whose colors the rescued merchant flew; none when it flew no faction's.
export const RESCUE_STANDING_GAIN = 2;

export const isRescueHullTier = (hullTier) => Object.hasOwn(RESCUE_CAPTAIN_XP, hullTier);
