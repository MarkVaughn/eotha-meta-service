// Combat settlement (eotha-contracts 1.33.0, a defeat's fine_credits 1.36.0, lockout_station_ids 1.37.0, crime_guild_id
// 1.47.0, revealed_guild_yard_id and revealed_guild_yard_h3 1.48.0, assault_mission_id 1.83.0; design 7 and 8.4): what this service does with the
// engine's signed `CombatOutcomeClaim`. The claim reaches it on two paths, the engine's own penalty delivery
// (PENALTY_KIND_COMBAT_OUTCOME, POST /internal/v1/rtse/penalty-events) and the client's relay (POST /game/combat/settle), and settleCombatOutcome is the
// one transaction both share: whichever arrives first commits every effect, keyed by the claim's nonce in
// CombatLedger, and the other is answered with what that commit recorded. A pilot's fight settles once as well, by
// the claim's combat_id: a second claim for a fight already settled (the engine signs it again, with a new nonce,
// after a crash) is answered with the first settlement.
//
// The engine reports what happened in numbers and crew ids; this service decides what they mean. Cargo is never settled
// from this claim: a forfeit or loaded salvage reaches it through the signed CargoManifest (POST /game/cargo/manifest),
// and a forfeit also through the engine's own CargoLossClaim (src/lib/cargo-loss.js).
import { verify } from 'node:crypto';
import {
  BY_THE_BOOK_PIRACY_MORALE_LOSS,
  CIVILIAN_ATTACK_MORALE_LOSS,
  COMBAT_CITATION_MS,
  COMBAT_CLAIM_MAX_FUTURE_SKEW_MS,
  COMBAT_CLAIM_MAX_LIST,
  COMBAT_CLAIM_MAX_STRING,
  COMBAT_CREW_XP_MAX,
  COMBAT_CREW_XP_MIN,
  COMBAT_CREW_XP_MIN_BEATS,
  COMBAT_CREW_XP_SHARE,
  COMBAT_LOCKOUT_TIER,
  COMBAT_OUTCOME,
  COMBAT_OUTCOME_NAMES,
  COMBAT_TRAUMA_DURATION_MS,
  COMBAT_TRAUMA_TYPE,
  DEFEAT_MORALE_CARE_CLASSES,
  DEFEAT_MORALE_SHOCK,
  DEFEAT_MORALE_SHOCK_CARED,
  DEFEAT_MORALE_SHOCK_IMMUNE_QUIRKS,
  LATE_SETTLEMENT_TOLERANCE_MS,
  LOYALIST_HOME_FIGHT_MORALE_LOSS,
  LOYALIST_RIVAL_WIN_MORALE_GAIN,
  PERFECTIONIST_DISENGAGE_MORALE_LOSS,
  PRIVATEERING_STANDING_GAIN,
  STRIKE_WING_RIVAL_STANDING_GAIN,
  RECOVERY_MODE,
  RESTORE_DURATION_MAX_MS,
  RESTORE_DURATION_MIN_MS,
  SPARTAN_DAMAGED_WIN_HULL_PCT,
  SPARTAN_DAMAGED_WIN_MORALE_GAIN
} from '../config/combat.js';
import { QUIRKS } from '../config/crew.js';
import {
  SETTLEMENT, moraleAfterGain, moraleAfterLoss, moraleBand, shoreContactsNote, withoutShoreContacts
} from '../config/crew-morale.js';
import { MIN_COMPONENT_HEALTH_PCT } from '../config/customs.js';
import { FACTION_IDS, RIVALS } from '../config/factions.js';
import { CRIME_GUILD_IDS } from '../config/guild.js';
import { MAX_REWARD_CREDITS } from '../config/missions.js';
import { awardCaptainXp } from './captain.js';
import { lotsPayload } from './cargo.js';
import { rivalFaction } from './combat-orders.js';
import { CombatOutcome, ComponentType, NpcRole } from './contracts/combat.js';
import {
  activeCrewOf,
  deductCrewRevenueShare,
  payrollCrewOf,
  recordCombatDuty,
  recordCrewSettlement
} from './crew.js';
import { takeCredits } from './customs.js';
import { imposeGuildBan } from './guild-ban.js';
import {
  LEAD_SOURCES, fillGuildYardTag, isYardId, isYardSystem, recordKnownGuildYard, targetTagFromJson, targetTagOf
} from './guild-yard-lead.js';
import { isTraumatized } from './infirmary.js';
import {
  flagForCustoms,
  lockedShipForPlayer,
  projectionForDuplicate,
  recordAuthorityUpdate,
  retryOnUniqueViolation
} from './penalty-settlement.js';
import { LEDGER_REASONS, adjustReputation, factionsClaim } from './reputation.js';
import { SETTLEMENT_TRANSACTION } from '../config/database.js';
import { quirkCredits, quirkSum } from '../config/pilot-quirks.js';
import { CREDIT_REASONS, changeCredits } from './credits.js';

export const COMBAT_OUTCOME_DOMAIN = Buffer.from('EOTHA_COMBAT_OUTCOME_V1', 'ascii'); // 23 bytes
// The domain of a claim from an assault run (a non-empty assault_mission_id), 23 bytes too.
export const ASSAULT_COMBAT_OUTCOME_DOMAIN = Buffer.from('EOTHA_COMBAT_OUTCOME_V2', 'ascii');

const U32_MAX = 0xffff_ffff;
// The factions a claim's faction_rep_delta may name (CombatOutcomeClaim.rep_target_faction).
const REP_TARGET_FACTIONS = Object.freeze(['alpha', 'beta', 'gamma', 'independent']);
// ComponentType number -> the component type this service stores (COMPONENT_TYPE_HULL -> HULL).
const COMPONENT_TYPE_KEYS = Object.freeze(Object.fromEntries(
  Object.entries(ComponentType)
    .filter(([name, n]) => typeof n === 'number' && n > 0)
    .map(([name, n]) => [n, name.replace(/^COMPONENT_TYPE_/, '')])
));

// --- The claim ------------------------------------------------------------------------------------------------------

const lenPrefixed = (value) => {
  const bytes = Buffer.from(value, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(bytes.length);
  return Buffer.concat([len, bytes]);
};
const u32 = (value) => {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value);
  return buf;
};
const i32 = (value) => {
  const buf = Buffer.alloc(4);
  buf.writeInt32LE(value);
  return buf;
};
const u64 = (value) => {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
};
const u8 = (flag) => Buffer.from([flag ? 1 : 0]);
const bytes16 = (value, field) => {
  if (value.length !== 16) throw new Error(`${field} must be 16 bytes.`);
  return value;
};

/**
 * The canonical bytes the engine signs under EOTHA_COMBAT_OUTCOME_V1 (eotha-contracts `simulation.proto`
 * CombatOutcomeClaim, and the fixed vectors of `scripts/check-combat-outcome-vector.js`). `claim` is in the form
 * claimFromProto and claimFromJson return. A non-zero fine_credits (1.36.0) is signed as a suffix after the nonce, so a
 * claim without a fine signs as it did before, a non-empty lockout_station_ids (1.37.0) as a suffix after it, so a
 * claim naming no station signs as it did before, a non-empty crime_guild_id (1.47.0) as a suffix after that, so a
 * claim naming no guild signs as it did before, and a non-empty revealed_guild_yard_id with its revealed_guild_yard_h3
 * (1.48.0) as a suffix after that, so a claim revealing no shipyard signs as it did before. A non-empty
 * assault_mission_id (1.83.0) signs under EOTHA_COMBAT_OUTCOME_V2 instead and is the last suffix. Throws on a malformed
 * field; verifyCombatOutcomeClaim never does.
 */
export function canonicalCombatOutcomePayload(claim) {
  return Buffer.concat([
    claim.assaultMissionId ? ASSAULT_COMBAT_OUTCOME_DOMAIN : COMBAT_OUTCOME_DOMAIN,
    lenPrefixed(claim.pilotId),
    lenPrefixed(claim.shipId),
    bytes16(claim.combatId, 'combatId'),
    lenPrefixed(claim.systemH3),
    u32(claim.outcome),
    u32(claim.primaryEnemyRole),
    lenPrefixed(claim.primaryEnemyFaction),
    u8(claim.playerInitiated),
    u32(claim.enemiesDisabled),
    u32(claim.beatsElapsed),
    u32(claim.rewardCredits),
    u32(claim.captainXp),
    u32(claim.penaltyCredits),
    i32(claim.factionRepDelta),
    lenPrefixed(claim.repTargetFaction),
    u32(claim.stationLockoutMin),
    u8(claim.issueCustomsCitation),
    u32(claim.hullEndPct),
    u32(claim.componentWear.length),
    ...claim.componentWear.flatMap((wear) => [u32(wear.componentType), u32(wear.wearPct)]),
    u32(claim.injuredCrewIds.length),
    ...claim.injuredCrewIds.map(lenPrefixed),
    u32(claim.usedCrewIds.length),
    ...claim.usedCrewIds.map(lenPrefixed),
    // A lot is signed in the CargoManifest V2 layout, its count first.
    lotsPayload(claim.salvageLots),
    lenPrefixed(claim.bountyMissionId),
    u32(claim.restoreDurationMs),
    u64(claim.completedAtMs),
    bytes16(claim.nonce, 'nonce'),
    ...(claim.fineCredits ? [u32(claim.fineCredits)] : []),
    ...(claim.lockoutStationIds.length
      ? [u32(claim.lockoutStationIds.length), ...claim.lockoutStationIds.map(lenPrefixed)]
      : []),
    ...(claim.crimeGuildId ? [lenPrefixed(claim.crimeGuildId)] : []),
    ...(claim.revealedGuildYardId ? [lenPrefixed(claim.revealedGuildYardId), lenPrefixed(claim.revealedGuildYardH3)] : []),
    ...(claim.assaultMissionId ? [lenPrefixed(claim.assaultMissionId)] : [])
  ]);
}

/** Whether the engine's claim key `publicKey` signed `claim`. Never throws. */
export function verifyCombatOutcomeClaim(claim, publicKey) {
  if (!publicKey || claim?.signature?.length !== 64) return false;
  try {
    return verify(null, canonicalCombatOutcomePayload(claim), publicKey, claim.signature);
  } catch {
    return false;
  }
}

// A station or outpost entity id as lockout_station_ids names it, and a mission id as assault_mission_id names it: a
// lowercase hyphenated UUID.
const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Why `claim` can never be settled at `nowMs`, or null: the verifier rules of the contract (a 16-byte combat_id and
 * nonce, a known outcome, hull_end_pct at most 100, restore_duration_ms in 90000..=600000 on DEFEAT_DISABLED and 0
 * otherwise, fine_credits 0 on any outcome but DEFEAT_DISABLED, every lockout_station_ids entry a lowercase hyphenated
 * UUID and none at all without a station_lockout_min, and a crime_guild_id (1.47.0) that is empty or "merc-guild" and,
 * when set, on a fight the pilot opened with no standing change, no citation and a station named, and a revealed
 * shipyard (1.48.0) with both of its fields or neither, a lowercase hyphenated UUID and a 15 character lowercase hex
 * cell, only on a victory over pirates), an assault_mission_id (1.83.0) that is empty or a lowercase hyphenated UUID,
 * at most one wear
 * entry per known component type, each at most 100 points, and an end no further ahead of this service's clock than COMBAT_CLAIM_MAX_FUTURE_SKEW_MS.
 */
export function combatClaimProblem(claim, nowMs) {
  if (claim.combatId.length !== 16) return 'combat_id is not 16 bytes';
  if (claim.nonce.length !== 16) return 'nonce is not 16 bytes';
  if (!COMBAT_OUTCOME_NAMES[claim.outcome]) return 'outcome is not a known combat outcome';
  if (claim.hullEndPct > 100) return 'hull_end_pct is above 100';
  if (claim.outcome === COMBAT_OUTCOME.DEFEAT_DISABLED) {
    if (claim.restoreDurationMs < RESTORE_DURATION_MIN_MS || claim.restoreDurationMs > RESTORE_DURATION_MAX_MS) {
      return 'restore_duration_ms is outside 90000..=600000 on a defeat';
    }
  } else if (claim.restoreDurationMs !== 0) {
    return 'restore_duration_ms is set on an outcome other than a defeat';
  } else if (claim.fineCredits !== 0) {
    return 'fine_credits is set on an outcome other than a defeat';
  }
  if (claim.lockoutStationIds.some((id) => !LOWERCASE_UUID.test(id))) {
    return 'lockout_station_ids names a station that is not a lowercase hyphenated UUID';
  }
  if (claim.lockoutStationIds.length > 0 && claim.stationLockoutMin === 0) {
    return 'lockout_station_ids is set without a station_lockout_min';
  }
  if (claim.crimeGuildId) {
    if (!CRIME_GUILD_IDS.includes(claim.crimeGuildId)) return 'crime_guild_id names a guild other than merc-guild or casino-house';
    if (!claim.playerInitiated) return 'crime_guild_id is set on a fight the pilot did not open';
    if (claim.factionRepDelta !== 0 || claim.repTargetFaction !== '') return 'crime_guild_id is set with a standing change';
    if (claim.issueCustomsCitation) return 'crime_guild_id is set with a customs citation';
    if (claim.lockoutStationIds.length === 0) return 'crime_guild_id is set without a locked-out station';
  }
  if (claim.revealedGuildYardId || claim.revealedGuildYardH3) {
    if (!claim.revealedGuildYardId || !claim.revealedGuildYardH3) return 'only one of revealed_guild_yard_id and revealed_guild_yard_h3 is set';
    if (!isYardId(claim.revealedGuildYardId)) return 'revealed_guild_yard_id is not a lowercase hyphenated UUID';
    if (!isYardSystem(claim.revealedGuildYardH3)) return 'revealed_guild_yard_h3 is not 15 characters of lowercase hex';
    if (!isVictory(claim.outcome) || claim.primaryEnemyRole !== NpcRole.NPC_ROLE_PIRATE) {
      return 'a revealed shipyard is set on a fight other than a victory over pirates';
    }
  }
  if (claim.assaultMissionId && !LOWERCASE_UUID.test(claim.assaultMissionId)) {
    return 'assault_mission_id is not a lowercase hyphenated UUID';
  }
  const types = claim.componentWear.map((wear) => wear.componentType);
  if (types.some((type) => !COMPONENT_TYPE_KEYS[type]) || new Set(types).size !== types.length) {
    return 'component_wear names an unknown component type or one twice';
  }
  if (claim.componentWear.some((wear) => wear.wearPct > 100)) return 'component_wear is above 100 points';
  if (claim.completedAtMs > nowMs + COMBAT_CLAIM_MAX_FUTURE_SKEW_MS) return 'completed_at_ms is in the future';
  return null;
}

/**
 * A decoded protobuf CombatOutcomeClaim (PenaltyDelivery.combat_outcome) in the form this module settles: bytes as
 * Buffers, completed_at_ms as a number. Null when completed_at_ms is past what a number holds exactly.
 */
export function claimFromProto(message) {
  const completedAtMs = Number(message.completedAtMs);
  if (!Number.isSafeInteger(completedAtMs) || completedAtMs < 0) return null;
  return {
    pilotId: message.pilotId,
    shipId: message.shipId,
    combatId: Buffer.from(message.combatId),
    systemH3: message.systemH3,
    outcome: message.outcome,
    primaryEnemyRole: message.primaryEnemyRole,
    primaryEnemyFaction: message.primaryEnemyFaction,
    playerInitiated: message.playerInitiated,
    enemiesDisabled: message.enemiesDisabled,
    beatsElapsed: message.beatsElapsed,
    rewardCredits: message.rewardCredits,
    captainXp: message.captainXp,
    penaltyCredits: message.penaltyCredits,
    factionRepDelta: message.factionRepDelta,
    repTargetFaction: message.repTargetFaction,
    stationLockoutMin: message.stationLockoutMin,
    issueCustomsCitation: message.issueCustomsCitation,
    hullEndPct: message.hullEndPct,
    componentWear: message.componentWear.map((wear) => ({ componentType: wear.componentType, wearPct: wear.wearPct })),
    injuredCrewIds: [...message.injuredCrewIds],
    usedCrewIds: [...message.usedCrewIds],
    salvageLots: message.salvageLots.map(storedLot),
    bountyMissionId: message.bountyMissionId,
    restoreDurationMs: message.restoreDurationMs,
    completedAtMs,
    nonce: Buffer.from(message.nonce),
    signature: Buffer.from(message.signature),
    fineCredits: message.fineCredits ?? 0,
    lockoutStationIds: [...(message.lockoutStationIds ?? [])],
    crimeGuildId: message.crimeGuildId ?? '',
    revealedGuildYardId: message.revealedGuildYardId ?? '',
    revealedGuildYardH3: message.revealedGuildYardH3 ?? '',
    revealedGuildYardTargetTag: targetTagOf(message.revealedGuildYardTargetTag),
    assaultMissionId: message.assaultMissionId ?? ''
  };
}

const storedLot = (lot) => ({
  resourceType: lot.resourceType,
  unitsMilli: lot.unitsMilli,
  grade: lot.grade,
  purityBp: lot.purityBp,
  originSystemH3: lot.originSystemH3,
  originFactionId: lot.originFactionId,
  customsStatus: lot.customsStatus
});

// Reading proto-JSON (camelCase field names, a zero value omitted, 64-bit integers and possibly 32-bit ones as
// decimal strings, bytes as base64, enums by name or number). Each reader throws Malformed on a value of the wrong shape.
class Malformed extends Error {}
const malformed = () => { throw new Malformed(); };
const absent = (value) => value === undefined || value === null;
const BASE64 = /^[A-Za-z0-9+/_-]*={0,2}$/;
const jsonString = (value) => {
  if (absent(value)) return '';
  return typeof value === 'string' && value.length <= COMBAT_CLAIM_MAX_STRING ? value : malformed();
};
const jsonBool = (value) => (absent(value) ? false : typeof value === 'boolean' ? value : malformed());
const jsonUint = (value, max = U32_MAX) => {
  if (absent(value)) return 0;
  const number = typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) && number >= 0 && number <= max ? number : malformed();
};
const jsonInt32 = (value) => {
  if (absent(value)) return 0;
  const number = typeof value === 'string' && /^-?(0|[1-9][0-9]{0,9})$/.test(value) ? Number(value) : value;
  return Number.isInteger(number) && number >= -0x8000_0000 && number <= 0x7fff_ffff ? number : malformed();
};
// An enum by its name in the generated `values`, or by its number (one this build does not know included).
const jsonEnum = (value, values) =>
  (typeof value === 'string' && typeof values[value] === 'number' ? values[value] : jsonUint(value));
const jsonBytes = (value) => {
  if (absent(value)) return Buffer.alloc(0);
  return typeof value === 'string' && value.length <= 128 && BASE64.test(value) ? Buffer.from(value, 'base64') : malformed();
};
const jsonList = (value, read) => {
  if (absent(value)) return [];
  return Array.isArray(value) && value.length <= COMBAT_CLAIM_MAX_LIST ? value.map(read) : malformed();
};
const jsonObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : malformed());

/**
 * A relayed CombatOutcomeClaim, as the client sends it in camelCase proto-JSON, in the form this module settles
 * (see claimFromProto), or null when any field has the wrong shape. Says nothing about the signature.
 */
export function claimFromJson(raw) {
  try {
    const claim = jsonObject(raw);
    return {
      pilotId: jsonString(claim.pilotId),
      shipId: jsonString(claim.shipId),
      combatId: jsonBytes(claim.combatId),
      systemH3: jsonString(claim.systemH3),
      outcome: jsonEnum(claim.outcome, CombatOutcome),
      primaryEnemyRole: jsonEnum(claim.primaryEnemyRole, NpcRole),
      primaryEnemyFaction: jsonString(claim.primaryEnemyFaction),
      playerInitiated: jsonBool(claim.playerInitiated),
      enemiesDisabled: jsonUint(claim.enemiesDisabled),
      beatsElapsed: jsonUint(claim.beatsElapsed),
      rewardCredits: jsonUint(claim.rewardCredits),
      captainXp: jsonUint(claim.captainXp),
      penaltyCredits: jsonUint(claim.penaltyCredits),
      factionRepDelta: jsonInt32(claim.factionRepDelta),
      repTargetFaction: jsonString(claim.repTargetFaction),
      stationLockoutMin: jsonUint(claim.stationLockoutMin),
      issueCustomsCitation: jsonBool(claim.issueCustomsCitation),
      hullEndPct: jsonUint(claim.hullEndPct),
      componentWear: jsonList(claim.componentWear, (entry) => {
        const wear = jsonObject(entry);
        return { componentType: jsonEnum(wear.componentType, ComponentType), wearPct: jsonUint(wear.wearPct) };
      }),
      injuredCrewIds: jsonList(claim.injuredCrewIds, jsonString),
      usedCrewIds: jsonList(claim.usedCrewIds, jsonString),
      salvageLots: jsonList(claim.salvageLots, (entry) => {
        const lot = jsonObject(entry);
        return {
          resourceType: jsonString(lot.resourceType),
          unitsMilli: jsonUint(lot.unitsMilli),
          grade: jsonUint(lot.grade),
          purityBp: jsonUint(lot.purityBp),
          originSystemH3: jsonString(lot.originSystemH3),
          originFactionId: jsonString(lot.originFactionId),
          customsStatus: jsonString(lot.customsStatus)
        };
      }),
      bountyMissionId: jsonString(claim.bountyMissionId),
      restoreDurationMs: jsonUint(claim.restoreDurationMs),
      completedAtMs: jsonUint(claim.completedAtMs, Number.MAX_SAFE_INTEGER),
      nonce: jsonBytes(claim.nonce),
      signature: jsonBytes(claim.signature),
      fineCredits: jsonUint(claim.fineCredits),
      lockoutStationIds: jsonList(claim.lockoutStationIds, jsonString),
      crimeGuildId: jsonString(claim.crimeGuildId),
      revealedGuildYardId: jsonString(claim.revealedGuildYardId),
      revealedGuildYardH3: jsonString(claim.revealedGuildYardH3),
      // Not signed, so a malformed one is empty rather than a malformed claim.
      revealedGuildYardTargetTag: targetTagFromJson(claim.revealedGuildYardTargetTag),
      assaultMissionId: jsonString(claim.assaultMissionId)
    };
  } catch (err) {
    if (err instanceof Malformed) return null;
    throw err;
  }
}

/** The PenaltyDelivery.delivery_id of the engine's own delivery of `claim`. */
export const combatDeliveryId = (claim) => `COMBAT_OUTCOME:${claim.pilotId}:${claim.nonce.toString('hex')}`;

// --- Settlement -----------------------------------------------------------------------------------------------------

/** The seniority XP each crew member a fight utilized earns, before its quirk (see COMBAT_CREW_XP_SHARE). */
export const combatCrewXp = (captainXp) =>
  Math.min(COMBAT_CREW_XP_MAX, Math.max(COMBAT_CREW_XP_MIN, Math.round(captainXp * COMBAT_CREW_XP_SHARE)));

/**
 * Whether the crew fought in `claim`'s fight and so learn from it: a victory, or a fight that ran to at least
 * COMBAT_CREW_XP_MIN_BEATS beats. A fight that ended on its first beat without a win (an instant disengage) was empty.
 */
export const crewFoughtIn = (claim) =>
  claim.outcome === COMBAT_OUTCOME.VICTORY_CLEAR
  || claim.outcome === COMBAT_OUTCOME.VICTORY_ROUTED
  || claim.beatsElapsed >= COMBAT_CREW_XP_MIN_BEATS;

/**
 * Whether a defeat settled at `nowMs` is late: later than LATE_SETTLEMENT_TOLERANCE_MS before the end of the restore
 * the engine is already counting down (completed_at_ms + restore_duration_ms). A late defeat is never towed and
 * never charged: the ship has restored itself, or is about to.
 */
export const isLateDefeatSettlement = (claim, nowMs) =>
  nowMs > claim.completedAtMs + claim.restoreDurationMs - LATE_SETTLEMENT_TOLERANCE_MS;

const isVictory = (outcome) => outcome === COMBAT_OUTCOME.VICTORY_CLEAR || outcome === COMBAT_OUTCOME.VICTORY_ROUTED;
// The peaceful NPCs a pilot can turn on: a merchant and a mining barge.
const CIVILIAN_ROLES = Object.freeze([NpcRole.NPC_ROLE_MERCHANT, NpcRole.NPC_ROLE_MINER]);
/** Whether the pilot of `claim` attacked a merchant or a mining barge (one the claim names as its primary enemy). */
export const attackedCivilian = (claim) => claim.playerInitiated && CIVILIAN_ROLES.includes(claim.primaryEnemyRole);

/**
 * How `member`'s quirk reacts to the fight `claim` settles (see BY_THE_BOOK_PIRACY_MORALE_LOSS in
 * src/config/combat.js): `[{ quirk, effect, moraleGain }]` or `[{ quirk, effect, moraleLoss }]`, empty when its quirk
 * has nothing to say. The primary enemy's faction (primary_enemy_faction) is the side a LOYALIST sees fought; only a
 * great faction is a home it minds, as only one is a home it refuses to fire on (src/lib/combat-orders.js).
 */
export function combatQuirkReactions(member, claim) {
  const react = (effect, change) => [{ quirk: QUIRKS[member.quirkId].key, effect, ...change }];
  switch (QUIRKS[member.quirkId]?.key) {
    case 'BY_THE_BOOK':
      return attackedCivilian(claim) ? react('ATTACKED_CIVILIAN', { moraleLoss: BY_THE_BOOK_PIRACY_MORALE_LOSS }) : [];
    case 'LOYALIST': {
      const home = member.homeFactionId;
      if (!FACTION_IDS.includes(home) || !claim.primaryEnemyFaction) return [];
      if (claim.primaryEnemyFaction === home) return react('FOUGHT_HOME_FACTION', { moraleLoss: LOYALIST_HOME_FIGHT_MORALE_LOSS });
      return isVictory(claim.outcome) && claim.primaryEnemyFaction === rivalFaction(home)
        ? react('BEAT_RIVAL_FACTION', { moraleGain: LOYALIST_RIVAL_WIN_MORALE_GAIN })
        : [];
    }
    case 'SPARTAN':
      return isVictory(claim.outcome) && claim.hullEndPct < SPARTAN_DAMAGED_WIN_HULL_PCT
        ? react('DAMAGED_WIN', { moraleGain: SPARTAN_DAMAGED_WIN_MORALE_GAIN })
        : [];
    case 'PERFECTIONIST':
      return claim.outcome === COMBAT_OUTCOME.DISENGAGED
        ? react('DISENGAGED', { moraleLoss: PERFECTIONIST_DISENGAGE_MORALE_LOSS })
        : [];
    default:
      return [];
  }
}

/**
 * How `member` reacts to the fight `claim` settles: `{ civilianAttackLoss, quirkEffects }`. A pilot who attacked a
 * harmless ship (attackedCivilian) costs every member CIVILIAN_ATTACK_MORALE_LOSS (`civilianAttackLoss`, 0 otherwise),
 * without stacking it on its quirk's losses (combatQuirkReactions): a member whose quirk losses for the fight already
 * come to at least that much keeps only those, and smaller ones give way to it and are left out of `quirkEffects`. A
 * quirk's gain is never left out here (but see applyMoraleReactions for a member the loss resigns).
 */
export function combatMoraleReactions(member, claim) {
  const quirkEffects = combatQuirkReactions(member, claim);
  const quirkLoss = quirkEffects.reduce((total, { moraleLoss = 0 }) => total + moraleLoss, 0);
  if (!attackedCivilian(claim) || quirkLoss >= CIVILIAN_ATTACK_MORALE_LOSS) return { civilianAttackLoss: 0, quirkEffects };
  return {
    civilianAttackLoss: CIVILIAN_ATTACK_MORALE_LOSS,
    quirkEffects: quirkEffects.filter(({ moraleLoss }) => !moraleLoss)
  };
}

/**
 * The faction a privateer earns standing with for `claim` if it flies that faction's colors in a contested border
 * system (see PRIVATEERING_STANDING_GAIN), or null: for a victory in a fight the pilot started against a merchant or
 * mining barge of a faction with a rival, that rival. Null for a guild crime (crimeGuild), which earns no standing.
 */
export const privateeringFaction = (claim) =>
  (!crimeGuild(claim) && attackedCivilian(claim) && isVictory(claim.outcome)
    ? rivalFaction(claim.primaryEnemyFaction)
    : null);

/**
 * Whether `territory` (as src/lib/territory.js looks it up, or null when it could not be) is a contested border: an
 * uncontrolled cell with both factions of a rival pair among its ring-1 neighbors.
 */
export const isContestedBorder = (territory) =>
  Boolean(territory) && territory.controllingFactionId === ''
  && RIVALS.some((pair) => pair.every((factionId) => territory.neighborFactionIds.includes(factionId)));

/**
 * The faction that punishes the crime `claim` signs (station_lockout_min, issue_customs_citation; see
 * COMBAT_CITATION_MS in src/config/combat.js), or null: the great faction the claim's standing change names
 * (rep_target_faction). Null too for a claim that signs no crime, and for a guild crime (crimeGuild), which no
 * faction punishes.
 */
export const crimeFaction = (claim) =>
  ((claim.stationLockoutMin > 0 || claim.issueCustomsCitation) && !claim.crimeGuildId
    && FACTION_IDS.includes(claim.repTargetFaction)
    ? claim.repTargetFaction
    : null);

/**
 * The guild whose neutral ground the pilot broke by opening the fight `claim` settles (crime_guild_id, eotha-contracts
 * 1.47.0), or null. combatClaimProblem admits only "merc-guild", on a claim that names the shipyard and a lockout.
 */
export const crimeGuild = (claim) => (claim.crimeGuildId ? claim.crimeGuildId : null);

/**
 * The crime `claim` signs, as this service imposes it: `{ factionId, guildId, lockoutStationIds, lockoutUntilMs,
 * citationIssuedAtMs, citationUntilMs }`, each time 0 and `lockoutStationIds` empty for what the claim does not
 * impose, `factionId` null when no great faction punishes it (crimeFaction), `guildId` null unless it is a guild crime
 * (crimeGuild), and null for a claim that signs no crime. The lockout bars only the stations the claim names
 * (lockout_station_ids, 1.37.0: the punishing faction's stations and outposts in the fight's system, or with a guild
 * crime the guild shipyard there), each once; a claim naming none (an engine older than 1.37.0) bars none. A guild
 * crime also bans the pilot from every shipyard of the guild, which applyCombatOutcome imposes (imposeGuildBan). Every
 * time runs from the end of the fight.
 */
export function combatCrime(claim) {
  if (claim.stationLockoutMin === 0 && !claim.issueCustomsCitation) return null;
  const factionId = crimeFaction(claim);
  const guildId = crimeGuild(claim);
  if (!factionId && !guildId) {
    return { factionId: null, guildId: null, lockoutStationIds: [], lockoutUntilMs: 0, citationIssuedAtMs: 0, citationUntilMs: 0 };
  }
  const lockoutStationIds = claim.stationLockoutMin > 0 ? [...new Set(claim.lockoutStationIds)] : [];
  // A guild crime cites no one: combatClaimProblem refuses one that sets issue_customs_citation.
  const cited = Boolean(factionId) && claim.issueCustomsCitation;
  return {
    factionId,
    guildId,
    lockoutStationIds,
    lockoutUntilMs: lockoutStationIds.length > 0 ? claim.completedAtMs + claim.stationLockoutMin * 60_000 : 0,
    citationIssuedAtMs: cited ? claim.completedAtMs : 0,
    citationUntilMs: cited ? claim.completedAtMs + COMBAT_CITATION_MS : 0
  };
}

// Inside `tx`, holding the pilot's lock: bars the pilot from each station `crime` (as combatCrime returns it) names
// until its lockoutUntilMs, as a customs capture bars one (StationLockout): a lockout already standing there that ends
// later keeps its end, and its tier. One already over at `nowMs` is not recorded, so a late settlement revives none.
async function lockOutOfStations(tx, playerId, crime, nowMs) {
  if (!crime?.lockoutUntilMs || crime.lockoutUntilMs <= nowMs) return;
  for (const stationId of crime.lockoutStationIds) {
    const where = { playerId_stationId: { playerId, stationId } };
    const existing = await tx.stationLockout.findUnique({ where });
    await tx.stationLockout.upsert({
      where,
      update: {
        until: new Date(Math.max(crime.lockoutUntilMs, existing?.until.getTime() ?? 0)),
        // The crime's own part, which paying the station's customs fines does not end (src/lib/customs-fines.js).
        crimeUntil: new Date(Math.max(crime.lockoutUntilMs, existing?.crimeUntil?.getTime() ?? 0)),
        ...(existing?.until.getTime() > nowMs ? {} : { tier: COMBAT_LOCKOUT_TIER })
      },
      create: {
        playerId, stationId, until: new Date(crime.lockoutUntilMs), crimeUntil: new Date(crime.lockoutUntilMs), tier: COMBAT_LOCKOUT_TIER
      }
    });
  }
}

/**
 * The CombatLedger columns that keep a settled claim's customs citation (`crime`, as combatCrime returns it) for the
 * signed enforcement projection (src/lib/enforcement-projection.js): every column null when it imposes none. Its
 * lockout is kept as StationLockout rows instead (lockOutOfStations).
 */
export const crimeLedgerColumns = (crime) => ({
  citationFactionId: crime?.citationUntilMs ? crime.factionId : null,
  citationIssuedAtMs: crime?.citationUntilMs ? BigInt(crime.citationIssuedAtMs) : null,
  citationUntil: crime?.citationUntilMs ? new Date(crime.citationUntilMs) : null
});

const refusal = (status, error, code) => ({ status, body: { error, code } });
const PILOT_NOT_FOUND = refusal(404, 'Pilot does not exist.', 'pilot_not_found');
const NONCE_CONFLICT = refusal(409, 'This claim\'s nonce already settled another pilot\'s fight.', 'combat_nonce_conflict');

// Inside `tx`, holding the pilot's lock: adds `amount` to the balance, never past what the balance column holds. A
// fight's pay cannot be refused (a defeat must settle), so a payout beyond the cap is cut to it.
async function creditCapped(tx, playerId, amount, entry) {
  if (amount <= 0) return 0;
  const { credits } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
  const after = Math.min(MAX_REWARD_CREDITS, credits + amount);
  await changeCredits(tx, playerId, after - credits, entry);
  return after - credits;
}

// Inside `tx`: takes each component's signed wear off its healthPct, never below MIN_COMPONENT_HEALTH_PCT (and never
// raising one already under it). A component the ship does not have installed takes none. Returns what changed, as
// `[{ type, wearPct, healthBefore, healthAfter }]`.
async function applyComponentWear(tx, ship, componentWear) {
  const health = [];
  for (const { componentType, wearPct } of componentWear) {
    const type = COMPONENT_TYPE_KEYS[componentType];
    const component = ship.components.find((c) => c.type === type && c.tier > 0);
    if (!component || wearPct === 0) continue;
    const healthAfter = Math.min(component.healthPct, Math.max(MIN_COMPONENT_HEALTH_PCT, component.healthPct - wearPct));
    if (healthAfter !== component.healthPct) {
      await tx.shipComponentRecord.update({ where: { id: component.id }, data: { healthPct: healthAfter } });
    }
    health.push({ type, wearPct, healthBefore: component.healthPct, healthAfter });
  }
  return health;
}

// Inside `tx`: each active crew member aboard `shipId` that the claim names hurt (injured_crew_ids) is incapacitated
// until COMBAT_TRAUMA_DURATION_MS after the fight ended; one named that is not active crew of the ship is ignored. The
// trauma runs from the end of the fight, never from the settlement, so a late settlement cannot stretch it; one already
// over by `nowMs`, or shorter than a trauma the member already has, changes nothing. Returns `[{ crewId, until }]`.
async function applyCombatTrauma(tx, shipId, claim, nowMs) {
  const untilMs = claim.completedAtMs + COMBAT_TRAUMA_DURATION_MS;
  if (claim.injuredCrewIds.length === 0 || untilMs <= nowMs) return [];
  const injured = new Set(claim.injuredCrewIds);
  const traumas = [];
  for (const member of await activeCrewOf(tx, shipId)) {
    if (!injured.has(member.id) || (member.traumaUntil?.getTime() ?? 0) >= untilMs) continue;
    const until = new Date(untilMs);
    await tx.crewMember.update({ where: { id: member.id }, data: { traumaUntil: until, traumaType: COMBAT_TRAUMA_TYPE } });
    traumas.push({ crewId: member.id, crewClass: member.crewClass, type: COMBAT_TRAUMA_TYPE, until: until.toISOString() });
  }
  return traumas;
}

// Inside `tx`: the defeat's morale shock. Every working member aboard (morale above 0, not held by customs) loses
// DEFEAT_MORALE_SHOCK, or DEFEAT_MORALE_SHOCK_CARED while a working Doctor or Chef not traumatized is aboard; a member
// with an immune quirk (COOL_HEADED) loses none. The captain's traits scale the loss as they scale any other. `bare`
// (crew id to morale) follows what each member's morale would be without Shore Contacts.
async function applyDefeatMoraleShock(tx, ship, nowMs, bare) {
  const working = (await activeCrewOf(tx, ship.id)).filter((member) => member.morale > 0 && !member.detained);
  const cared = working.some((member) => DEFEAT_MORALE_CARE_CLASSES.includes(member.crewClass) && !isTraumatized(member, nowMs));
  const shock = cared ? DEFEAT_MORALE_SHOCK_CARED : DEFEAT_MORALE_SHOCK;
  const effects = [];
  for (const member of working) {
    if (DEFEAT_MORALE_SHOCK_IMMUNE_QUIRKS.includes(QUIRKS[member.quirkId]?.key)) continue;
    const morale = moraleAfterLoss(member, shock, ship.traits);
    bare.set(member.id, moraleAfterLoss({ ...member, morale: bare.get(member.id) ?? member.morale }, shock, withoutShoreContacts(ship.traits)));
    await tx.crewMember.update({ where: { id: member.id }, data: { morale } });
    effects.push({ crewId: member.id, crewClass: member.crewClass, moraleBefore: member.morale, morale, moraleShock: member.morale - morale });
  }
  return effects;
}

/**
 * Inside `tx`, holding the pilot's lock: everything a DEFEAT_DISABLED claim costs beyond what any fight costs, settled
 * at `nowMs` (design 7.1 and 7.2). Every defeat consequence of the standard server goes through here, so a different
 * ruleset (a hardcore server's permadeath) replaces this one function.
 *
 * No debt, ever. Settled in time (see isLateDefeatSettlement) by a pilot who can pay the claim's penalty_credits, the
 * tow fee is taken whole and the ship is towed: the engine tows it on an answer of 0. Otherwise no tow fee is charged and
 * the ship stays disabled in place from the claim's completed_at_ms (the defeat) for its restore_duration_ms, the
 * countdown the engine already shows, so a late answer never moves it. Both ends are stored on the ship, so a
 * reconnect, an engine restart or a reissued token resumes the same countdown. Of two defeats the later one
 * (completed_at_ms) governs what is stored, so an old claim settling late cannot overwrite a newer countdown.
 *
 * The tow is decided from penalty_credits alone. A defeat's fine (fine_credits) is not charged here: applyCombatOutcome
 * takes it afterwards, out of what is left.
 *
 * Returns `{ recoveryMode, settledLate, towFeeCredits, enginesOfflineStartedAtMs, enginesOfflineUntilMs, moraleShock }`,
 * the engines-offline times 0 for a towed ship.
 */
export async function applyDefeatOutcome(tx, { playerId, ship, claim, nowMs, bare = new Map() }) {
  const startedAtMs = claim.completedAtMs;
  const untilMs = startedAtMs + claim.restoreDurationMs;
  const settledLate = isLateDefeatSettlement(claim, nowMs);
  let towed = false;
  if (!settledLate) {
    towed = await changeCredits(tx, playerId, -claim.penaltyCredits, {
      reason: CREDIT_REASONS.COMBAT_TOW_FEE, referenceId: claim.combatId.toString('hex')
    }) !== null;
  }
  const storedStartMs = ship.enginesOfflineStartedAt?.getTime() ?? null;
  if (storedStartMs === null || storedStartMs <= startedAtMs) {
    await tx.spaceship.update({
      where: { id: ship.id },
      data: towed
        ? { enginesOfflineStartedAt: null, enginesOfflineUntil: null }
        : { enginesOfflineStartedAt: new Date(startedAtMs), enginesOfflineUntil: new Date(untilMs) }
    });
  }
  return {
    recoveryMode: towed ? RECOVERY_MODE.TOWED : RECOVERY_MODE.DISABLED_RESTORING,
    settledLate,
    towFeeCredits: towed ? claim.penaltyCredits : 0,
    enginesOfflineStartedAtMs: towed ? 0 : startedAtMs,
    enginesOfflineUntilMs: towed ? 0 : untilMs,
    moraleShock: await applyDefeatMoraleShock(tx, ship, nowMs, bare)
  };
}

// Inside `tx`, after every other effect on the crew: each working member's reaction to the fight
// (combatMoraleReactions) moves its morale from where those left it, the loss for attacking a harmless ship first, then
// its quirk's reactions, a gain like any other and a loss scaled by the captain's traits like any other. A member the
// first loss leaves at morale 0 stays resigned: none of its quirk's reactions apply or are reported. Returns
// `[{ crewId, crewClass, moraleBefore, morale, civilianAttackLoss, quirkEffects }]`, `civilianAttackLoss` the morale
// that loss took (0 for none). `bare` follows the morale without Shore Contacts, as in applyDefeatMoraleShock.
async function applyMoraleReactions(tx, ship, claim, bare) {
  const effects = [];
  const bareTraits = withoutShoreContacts(ship.traits);
  for (const member of await activeCrewOf(tx, ship.id)) {
    if (member.morale <= 0 || member.detained) continue;
    const { civilianAttackLoss, quirkEffects } = combatMoraleReactions(member, claim);
    if (civilianAttackLoss === 0 && quirkEffects.length === 0) continue;
    const afterAttack = civilianAttackLoss > 0 ? moraleAfterLoss(member, civilianAttackLoss, ship.traits) : member.morale;
    const applied = afterAttack > 0 ? quirkEffects : [];
    const react = (from, traits) => applied.reduce((current, { moraleGain, moraleLoss }) => (moraleGain
      ? moraleAfterGain({ ...member, morale: current }, moraleGain)
      : moraleAfterLoss({ ...member, morale: current }, moraleLoss, traits)), from);
    const morale = react(afterAttack, ship.traits);
    let without = bare.get(member.id) ?? member.morale;
    if (civilianAttackLoss > 0) without = moraleAfterLoss({ ...member, morale: without }, civilianAttackLoss, bareTraits);
    if (without > 0) without = react(without, bareTraits);
    bare.set(member.id, without);
    if (morale !== member.morale) await tx.crewMember.update({ where: { id: member.id }, data: { morale } });
    effects.push({
      crewId: member.id,
      crewClass: member.crewClass,
      moraleBefore: member.morale,
      morale,
      civilianAttackLoss: member.morale - afterAttack,
      quirkEffects: applied
    });
  }
  return effects;
}

/**
 * The faction whose patrol-beating standing `claim` earns (C4_FACTION_ENVOY), or null: for a won fight, whoever started
 * it, whose primary enemy was a sentinel or border patrol of a faction with a rival, that rival. A guild warden is a
 * PEACEKEEPER, no faction's patrol. A fight of an assault run (assault_mission_id) earns none: the mission pays the
 * standing.
 */
export const rivalPatrolFaction = (claim) =>
  (!claim.assaultMissionId && claim.primaryEnemyRole === NpcRole.NPC_ROLE_SENTINEL && isVictory(claim.outcome)
    ? rivalFaction(claim.primaryEnemyFaction)
    : null);

/**
 * The faction a victory over a strike wing earns standing with for `claim` (see STRIKE_WING_RIVAL_STANDING_GAIN), or
 * null: for a won fight the pilot did not open whose primary enemy was a strike ship of a faction with a rival, that
 * rival. A fight of an assault run (assault_mission_id) is no wing fight: its commander is a strike ship too.
 */
export const strikeWingRivalFaction = (claim) =>
  (!claim.assaultMissionId
    && claim.primaryEnemyRole === NpcRole.NPC_ROLE_STRIKE_SHIP && !claim.playerInitiated && isVictory(claim.outcome)
    ? rivalFaction(claim.primaryEnemyFaction)
    : null);

// Inside `tx`, holding the pilot's lock: the standing earned with the rival of the faction whose strike wing `claim`
// beat. Returns `{ factionId, delta, standing }`, or null.
async function applyStrikeWing(tx, playerId, claim) {
  const factionId = strikeWingRivalFaction(claim);
  if (!factionId) return null;
  const before = await adjustReputation(tx, playerId, factionId, 0);
  const standing = await adjustReputation(tx, playerId, factionId, STRIKE_WING_RIVAL_STANDING_GAIN, { reason: LEDGER_REASONS.COMBAT_STRIKE_WING });
  return { factionId, delta: standing - before, standing };
}

// Inside `tx`, holding the pilot's lock: the standing the captain skill among `traits` earns with the rival of the
// patrol `claim` beat. Returns `{ factionId, delta, standing }`, or null.
async function applyRivalPatrol(tx, playerId, claim, traits) {
  const factionId = rivalPatrolFaction(claim);
  const gain = quirkSum(traits, 'rivalPatrolStanding');
  if (!factionId || !gain) return null;
  const before = await adjustReputation(tx, playerId, factionId, 0);
  const standing = await adjustReputation(tx, playerId, factionId, gain, { reason: LEDGER_REASONS.COMBAT_RIVAL_PATROL });
  return { factionId, delta: standing - before, standing };
}

// Inside `tx`, holding the pilot's lock: war privateering (PRIVATEERING_STANDING_GAIN) for a claim fought in a
// contested border system (`contested`, decided before the transaction), paid only while the pilot flies the colors
// of privateeringFaction(claim). Returns `{ factionId, delta, standing }`, or null.
async function applyPrivateering(tx, playerId, claim, contested) {
  const factionId = privateeringFaction(claim);
  if (!contested || !factionId) return null;
  const { activeColorsFactionId } = await tx.player.findUnique({ where: { id: playerId }, select: { activeColorsFactionId: true } });
  if (activeColorsFactionId !== factionId) return null;
  const before = await adjustReputation(tx, playerId, factionId, 0);
  const standing = await adjustReputation(tx, playerId, factionId, PRIVATEERING_STANDING_GAIN, { reason: LEDGER_REASONS.COMBAT_PRIVATEERING });
  return { factionId, delta: standing - before, standing };
}

// One entry per crew member a settlement changed, merging what each step did to it, with its morale as it is stored
// after all of them (`crew`, the active crew now; a member on Harbor Standby keeps what its payout step reported).
// `bare` is each member's morale without Shore Contacts after all of them.
function crewUpdatesOf({ duty, traumas, moraleShock, reactions, bare }, crew) {
  const byId = new Map();
  const entry = ({ crewId, crewClass, moraleBefore }) => {
    if (!byId.has(crewId)) byId.set(crewId, { crewId, crewClass, moraleBefore });
    return byId.get(crewId);
  };
  for (const effect of duty) Object.assign(entry(effect), effect);
  for (const { crewId, crewClass, type, until } of traumas) entry({ crewId, crewClass }).trauma = { type, until };
  for (const { moraleShock: loss, ...shock } of moraleShock) {
    const update = entry(shock);
    update.moraleBefore ??= shock.moraleBefore;
    update.moraleShock = loss;
  }
  for (const { crewId, crewClass, moraleBefore, civilianAttackLoss, quirkEffects } of reactions) {
    const update = entry({ crewId, crewClass, moraleBefore });
    update.moraleBefore ??= moraleBefore;
    if (civilianAttackLoss > 0) update.civilianAttackLoss = civilianAttackLoss;
    if (quirkEffects.length > 0) update.quirkEffects = [...(update.quirkEffects ?? []), ...quirkEffects];
  }
  return [...byId.values()].map((update) => {
    const member = crew.find((m) => m.id === update.crewId);
    if (!member) return update;
    // The payout step's own figure gives way to the one for every step together.
    const { moraleLossWithoutShoreContacts: _, ...rest } = update;
    const moraleBefore = update.moraleBefore ?? member.morale;
    return {
      ...rest,
      ...shoreContactsNote(moraleBefore, member.morale, bare.get(member.id) ?? member.morale),
      moraleBefore,
      morale: member.morale,
      moraleBand: moraleBand(member.morale, member.quirkId)
    };
  });
}

/**
 * Inside `tx`: keeps the shipyard `claim` reveals (a pirates' mercy plea, eotha-contracts 1.48.0) as `playerId`'s lead,
 * learned when the fight ended, unless the pilot already holds one to it (whose empty tag it fills). Returns
 * `{ stationId, systemH3, source, learnedAtMs, isNew }` for the lead the pilot holds, which is the earlier one when
 * `isNew` is false.
 */
async function revealGuildYard(tx, playerId, claim) {
  const { lead, isNew } = await recordKnownGuildYard(tx, playerId, {
    stationId: claim.revealedGuildYardId,
    systemH3: claim.revealedGuildYardH3,
    source: LEAD_SOURCES.MERCY_PLEA,
    sourceRef: claim.nonce.toString('hex'),
    learnedAtMs: claim.completedAtMs,
    targetTag: claim.revealedGuildYardTargetTag
  });
  return { stationId: lead.stationId, systemH3: lead.systemH3, source: lead.source, learnedAtMs: lead.learnedAt.getTime(), isNew };
}

// Inside `tx`, holding the pilot's lock: applies every effect of a verified `claim` that has not been settled, at
// `nowMs`, to the pilot and its active ship (the only ship a pilot flies; the claim's ship_id is the one the session
// token named, which is the same ship). Returns the settlement summary CombatLedger keeps.
//
// `contested` is whether the fight was in a contested border system, for war privateering (applyPrivateering).
//
// A crime the claim signs (combatCrime) bars the stations it names here (lockOutOfStations), and its customs citation
// is kept on the CombatLedger row settleCombatOutcome writes, which the signed enforcement projection reads, and also
// flags the session token (flagForCustoms). A guild crime (1.47.0) also bans the pilot from every shipyard of the
// guild (imposeGuildBan), for a time its offence streak sets; the summary's `guildBan` is
// `{ guildId, offences, untilMs }`, null for any other claim. A shipyard the beaten pirates gave away (1.48.0) is kept
// as the pilot's lead for good (revealGuildYard); the summary's `guildYardLead` is null for a claim revealing none.
async function applyCombatOutcome(tx, { playerId, ship, claim, nowMs, contested }) {
  // The pay first, so a defeat that also earned siege relief can pay its tow out of it.
  const payroll = await payrollCrewOf(tx, playerId, ship);
  const rewardCredits = quirkCredits(claim.rewardCredits, ship.traits, 'combatPayoutMult');
  const payout = deductCrewRevenueShare(payroll, ship.traits, rewardCredits);
  const combatId = claim.combatId.toString('hex');
  const netCredits = await creditCapped(tx, playerId, payout.netCredits, { reason: CREDIT_REASONS.COMBAT_PAY, referenceId: combatId });

  const captain = claim.captainXp > 0
    ? await awardCaptainXp(tx, ship.captain, claim.captainXp, { traits: ship.traits })
    : { xpGained: 0, currentLevel: ship.captain.level };

  let reputation = null;
  if (claim.factionRepDelta !== 0 && REP_TARGET_FACTIONS.includes(claim.repTargetFaction)) {
    const factionId = claim.repTargetFaction;
    const before = await adjustReputation(tx, playerId, factionId, 0);
    const standing = await adjustReputation(tx, playerId, factionId, claim.factionRepDelta, { reason: LEDGER_REASONS.COMBAT_SETTLED });
    reputation = { factionId, delta: standing - before, standing };
  }
  const privateering = await applyPrivateering(tx, playerId, claim, contested);
  const rivalPatrol = await applyRivalPatrol(tx, playerId, claim, ship.traits);
  const strikeWing = await applyStrikeWing(tx, playerId, claim);

  const componentHealth = await applyComponentWear(tx, ship, claim.componentWear);

  // The crew the fight used, and a Gunner on an armed ship, are utilized and learn from it (SETTLEMENT.COMBAT). A
  // paid fight settles the whole payroll as any payout does; an unpaid one only credits the crew who served. They earn
  // seniority XP only from a fight they fought (crewFoughtIn).
  const settlement = { kind: SETTLEMENT.COMBAT, usedCrewIds: claim.usedCrewIds };
  const crewXp = crewFoughtIn(claim) ? combatCrewXp(claim.captainXp) : 0;
  const duty = claim.rewardCredits > 0
    ? await recordCrewSettlement(tx, ship, payroll, { settlement, payout, deferred: false, captainXp: crewXp })
    : await recordCombatDuty(tx, ship, settlement, crewXp);
  const bare = duty.bare ?? new Map();

  const traumas = await applyCombatTrauma(tx, ship.id, claim, nowMs);

  const defeat = claim.outcome === COMBAT_OUTCOME.DEFEAT_DISABLED
    ? await applyDefeatOutcome(tx, { playerId, ship, claim, nowMs, bare })
    : null;
  // Any other outcome's penalty_credits (a fine, a parley buyout) is taken up to the balance, never beyond it.
  const penaltyCreditsCharged = defeat
    ? defeat.towFeeCredits
    : (claim.penaltyCredits > 0
      ? await takeCredits(tx, playerId, claim.penaltyCredits, { reason: CREDIT_REASONS.COMBAT_PENALTY, referenceId: combatId })
      : 0);
  // A defeat's fine (fine_credits, 1.36.0) comes after the tow decision, out of whatever balance is left, towed or not
  // and settled late or not; never beyond the balance, so never a debt. combatClaimProblem refuses one on any other
  // outcome.
  const fineCreditsCharged = defeat && claim.fineCredits > 0
    ? await takeCredits(tx, playerId, claim.fineCredits, { reason: CREDIT_REASONS.COMBAT_FINE, referenceId: combatId })
    : 0;

  const reactions = await applyMoraleReactions(tx, ship, claim, bare);

  const crime = combatCrime(claim);
  await lockOutOfStations(tx, playerId, crime, nowMs);
  if (crime?.citationUntilMs) await flagForCustoms(tx, playerId, crime.factionId, crime.citationUntilMs, nowMs);
  const guildBan = crime?.guildId
    ? await imposeGuildBan(tx, playerId, { guildId: crime.guildId, offenceAtMs: claim.completedAtMs })
    : null;
  const guildYardLead = claim.revealedGuildYardId ? await revealGuildYard(tx, playerId, claim) : null;

  const crewUpdates = crewUpdatesOf(
    { duty: duty.effects, traumas, moraleShock: defeat?.moraleShock ?? [], reactions, bare },
    await activeCrewOf(tx, ship.id)
  );

  return {
    combatId,
    nonce: claim.nonce.toString('hex'),
    outcome: COMBAT_OUTCOME_NAMES[claim.outcome],
    completedAtMs: claim.completedAtMs,
    settledAtMs: nowMs,
    recoveryMode: defeat?.recoveryMode ?? null,
    settledLate: defeat?.settledLate ?? false,
    towFeeCredits: defeat?.towFeeCredits ?? 0,
    enginesOfflineStartedAtMs: defeat?.enginesOfflineStartedAtMs ?? 0,
    enginesOfflineUntilMs: defeat?.enginesOfflineUntilMs ?? 0,
    grossCredits: rewardCredits,
    crewShareCredits: payout.crewShareCredits,
    netCredits,
    crewPayouts: payout.crewPayouts,
    penaltyCreditsCharged,
    fineCreditsCharged,
    captainXp: captain.xpGained,
    captainLevel: captain.currentLevel,
    reputation,
    privateering,
    rivalPatrol,
    strikeWing,
    crime,
    guildBan,
    guildYardLead,
    componentHealth,
    crewUpdates
  };
}

/**
 * Settles a verified `claim` for `playerId`, once per nonce and once per the pilot's fight (combat_id), for both the
 * engine's penalty delivery and the client's relay: one transaction under the pilot's lock that applies every effect
 * (applyCombatOutcome), records it in CombatLedger and raises the authority revision. A claim whose nonce is new but
 * whose fight the pilot already settled (the engine signs a finished fight again, with a fresh nonce, when it restarts
 * before recording the first claim) applies nothing and is answered, as a repeat, with that first settlement; the one
 * thing a repeat of either kind does is fill an empty shipyard target tag (fillGuildYardTag). `nowMs` is
 * the settlement time the tow decision is made at; it defaults to this service's clock once the lock is held, so waiting
 * for the lock cannot make a settlement look earlier than it is.
 *
 * War privateering needs to know whether the fight's system is a contested border, which only the engine's territory
 * lookup (`territory`, by default fastify.territory) can say. It is asked before the transaction, so the pilot's lock
 * is never held across a network call, and only for a claim privateering could pay (privateeringFaction); a lookup that
 * fails or is not configured counts as not contested, so the standing is never paid on a guess.
 *
 * Returns `{ failure }` (pilot_not_found, or a nonce that settled another pilot's claim), or `{ replayed, ledger,
 * authorityRevision, projection, credits, ship }`: `ledger` the CombatLedger row (its `summaryJson` the settlement
 * summary, as first committed when `replayed`), `projection` the signed enforcement projection at the committed
 * revision and `ship` the active ship as it stands now, for the token the relay reissues.
 */
export async function settleCombatOutcome({ prisma, fastify, playerId, claim, nowMs, territory = fastify.territory }) {
  const nonce = claim.nonce.toString('hex');
  const combatId = claim.combatId.toString('hex');
  const contested = privateeringFaction(claim) !== null
    && isContestedBorder(await territory?.lookup(claim.systemH3));
  return retryOnUniqueViolation(() => prisma.$transaction(async (tx) => {
    const ship = await lockedShipForPlayer(tx, playerId);
    if (!ship) return { failure: PILOT_NOT_FOUND };
    const settledAtMs = nowMs ?? Date.now();
    const current = async () => ({
      credits: (await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } })).credits,
      ship: {
        ...ship,
        components: await tx.shipComponentRecord.findMany({ where: { spaceshipId: ship.id } }),
        crew: await activeCrewOf(tx, ship.id),
        factions: await factionsClaim(tx, playerId)
      }
    });

    const byNonce = await tx.combatLedger.findUnique({ where: { nonce } });
    if (byNonce && byNonce.pilotId !== playerId) return { failure: NONCE_CONFLICT };
    const previous = byNonce ?? await tx.combatLedger.findUnique({ where: { pilotId_combatId: { pilotId: playerId, combatId } } });
    if (previous) {
      // The one effect a repeat has: its shipyard tag (1.66.0), for a lead kept without one.
      if (claim.revealedGuildYardId) await fillGuildYardTag(tx, playerId, claim.revealedGuildYardId, claim.revealedGuildYardTargetTag);
      const projection = await projectionForDuplicate(tx, fastify, playerId, previous.authorityRevision, settledAtMs);
      return { replayed: true, ledger: previous, authorityRevision: previous.authorityRevision, projection, ...(await current()) };
    }

    const summary = await applyCombatOutcome(tx, { playerId, ship, claim, nowMs: settledAtMs, contested });
    await tx.combatLedger.create({
      data: {
        nonce,
        pilotId: playerId,
        combatId,
        outcome: claim.outcome,
        settledAt: new Date(settledAtMs),
        enginesOfflineUntilMs: BigInt(summary.enginesOfflineUntilMs),
        ...crimeLedgerColumns(summary.crime),
        bountyMissionId: claim.bountyMissionId || null,
        summaryJson: summary
      }
    });
    const authority = await recordAuthorityUpdate(tx, fastify, playerId, {
      update: (authorityRevision) => tx.combatLedger.update({ where: { nonce }, data: { authorityRevision } })
    }, settledAtMs);
    const ledger = await tx.combatLedger.findUnique({ where: { nonce } });
    return { replayed: false, ledger, ...authority, ...(await current()) };
  }, SETTLEMENT_TRANSACTION));
}
