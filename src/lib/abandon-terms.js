import {
  ABANDON_TERMS, HOSTAGE_BASE_PENALTY, HOSTAGE_MINUTES_PER_POINT, HOSTAGE_TIME_PENALTY_CAP
} from '../config/missions.js';
import { missionFaction } from './reputation.js';

const NO_TERMS = Object.freeze({ reputation: 0, cooldownMs: 0 });

// What abandoning `offer` costs, abandoned while docked at its origin (`atOrigin`) or anywhere else, docked or in
// flight: the reputation lost with its sponsor (`factionId`, null for a mission tied to no faction, which loses
// none), the cooldown started at its origin and whether its passengers stay aboard as hostages. Every type has its
// ABANDON_TERMS wherever it is abandoned, except a passage: only cancelling it at its origin has them; abandoned
// anywhere else it costs nothing now, and a party aboard stays as hostages until the disembark charges the penalty.
export function abandonOutcome(offer, atOrigin) {
  const passage = offer.type === 'MISSION_TYPE_PASSAGE';
  const hostage = passage && !atOrigin && offer.required_berths > 0;
  const terms = !passage || atOrigin ? ABANDON_TERMS[offer.type] : NO_TERMS;
  const factionId = missionFaction(offer);
  return { hostage, factionId, reputationLoss: factionId ? terms.reputation : 0, cooldownMs: terms.cooldownMs };
}

const outcomeName = (hostage) => (hostage ? 'MISSION_ABANDON_OUTCOME_HOSTAGE' : 'MISSION_ABANDON_OUTCOME_CANCELLED');
const termsOf = ({ hostage, reputationLoss, cooldownMs }) => ({
  outcome: outcomeName(hostage), reputation_change: reputationLoss, cooldown_ms: cooldownMs
});
const tableOf = (terms) => ({ reputation_change: terms.reputation, cooldown_ms: terms.cooldownMs });

// The `abandon_terms` of GET /missions/active: what giving up a mission costs, stated before the pilot confirms.
// `by_type` is ABANDON_TERMS; `passage_away_from_origin` the passage exception; `hostage_penalty` what a disembark
// later charges for hostages (HOSTAGE_*), nothing for a mission tied to no faction; and `missions`, for each held
// offer in `offers`, the terms resolved for it at its origin and away from it, with the faction they are charged to
// (null when none).
export const abandonTermsBody = (offers) => ({
  by_type: Object.fromEntries(Object.entries(ABANDON_TERMS).map(([type, terms]) => [type, tableOf(terms)])),
  passage_away_from_origin: { outcome: outcomeName(true), ...tableOf(NO_TERMS) },
  hostage_penalty: {
    base_penalty: { ...HOSTAGE_BASE_PENALTY },
    minutes_per_point: HOSTAGE_MINUTES_PER_POINT,
    time_penalty_cap: HOSTAGE_TIME_PENALTY_CAP
  },
  missions: offers.map((offer) => {
    const atOrigin = abandonOutcome(offer, true);
    return {
      mission_id: offer.mission_id,
      faction_id: atOrigin.factionId,
      at_origin: termsOf(atOrigin),
      away_from_origin: termsOf(abandonOutcome(offer, false))
    };
  })
});
