import { computeShipAttributes, freeBerths } from '../../config/components.js';
import {
  COMPLETED_IDS_MAX,
  COMPLETED_IDS_WINDOW_MS,
  FREE_CANCEL_INTERVAL_MS,
  CREW_OPINIONS_MAX_OFFERS,
  MAX_OFFER_FUTURE_SKEW_MS,
  MAX_REWARD_CREDITS,
  MISSION_COOLDOWN_MS,
  RESCUE_PASSAGE_ACCEPT_WINDOW_MS,
  isAcceptedInFlight,
  isArmed,
  isAssault,
  lateCutoffMs,
  maxRewardCredits,
  missionLimits,
  requiresArmedShip,
  underMissionLimit
} from '../../config/missions.js';
import { crewMissionPayoutMult, withCaptain } from '../../config/crew.js';
import { CARGO_MAX_LOTS } from '../../config/cargo.js';
import { MISSION_UNLOCK_CATEGORIES } from '../../config/intel.js';
import { missionXp } from '../../config/captain.js';
import { BRIBE_SAVED_REP_MULTIPLIER, MAX_SEIZURE_FUTURE_SKEW_MS } from '../../config/customs.js';
import { H3_PATTERN, UUID_PATTERN } from '../../config/patterns.js';
import { CARGO_REFUSALS, applyCargoWrite, cargoLotSchema, toStoredLots } from '../../lib/cargo.js';
import {
  DOCKED_ENTITY_ID_PATTERN,
  SIGNATURE_B64_PATTERN,
  dockedReceiptRefusal,
  dockedReceiptSchema
} from '../../lib/docked-receipt.js';
import { awardCaptainXp, captainTraits } from '../../lib/captain.js';
import { dockedGateRefusal } from '../../lib/docked-gate.js';
import { activeLockouts, stationLockoutRefusal, takeCredits } from '../../lib/customs.js';
import { activeGuildBans } from '../../lib/guild-ban.js';
import { collectBribeShortfall, completionBribeCharge } from '../../lib/customs-bribe.js';
import { customsSeizureSchema, verifyCustomsSeizure } from '../../lib/customs-seizure.js';
import {
  activeCrewOf, clandestineBonusCredits, deductCrewRevenueShare, missionCrewOpinions, missionSettlement, payrollCrewOf,
  recordCovertAcceptance, recordCrewAbandonment, recordCrewSettlement
} from '../../lib/crew.js';
import { doctorCooldownReduction } from '../../config/crew-morale.js';
import { recordCrewDock } from '../../lib/crew-docking.js';
import { FREE_CANCEL_REASON, abandonOutcome, abandonTermsBody, freeCancelEndsAtMs } from '../../lib/abandon-terms.js';
import {
  abandonHeldMission, closeExpiredMissions, closedAsExpired, unboarded, reopenExpiredMission, reopenableMission
} from '../../lib/mission-abandon.js';
import { accruedPenalty, basePenalty, disembarkPlace, hostageMinutes, hostageState } from '../../lib/hostage.js';
import { verifyClaimSignature } from '../../lib/mission-claim.js';
import {
  MISSION_ARCHETYPES, MISSION_TYPES, MISSION_VISIBILITIES, isClassified, isCovert, isLegacyRow, missionEnum, missionOfferVersion, verifyMissionOffer
} from '../../lib/mission-offer.js';
import { fromStoredOffer, toActiveMission } from '../../lib/active-mission.js';
import { withColorsBonus } from '../../config/factions.js';
import {
  LEDGER_REASONS, adjustMissionReputation, adjustReputation, factionsClaim, isMissionSponsor, missionFaction, standingsOf,
  withCrewReputationBonus, withCrewRivalHarmCut,
  withQuirkReputationBonus, withSkillReputationBonus
} from '../../lib/reputation.js';
import { lockActiveShip, readActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import { settleCustomsSeizure } from '../../lib/penalty-settlement.js';
import { SETTLEMENT_TRANSACTION } from '../../config/database.js';
import { quirkCredits, quirkMult, quirkSum } from '../../config/pilot-quirks.js';
import { lockPilot } from '../../lib/pilot-lock.js';
import { recordOnboardingCharting } from '../../lib/onboarding.js';
import { CREDIT_REASONS, changeCredits } from '../../lib/credits.js';
import { addSharedSchemas } from '../../schemas/index.js';
import {
  cooldownResponses, lockoutsResponses, crewOpinionsResponses, acceptResponses, activeResponses, abandonResponses, disembarkResponses,
  completeResponses, seizureResponses
} from '../../schemas/missions.js';
import { SECURITY } from '../../schemas/shared.js';

const uint = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const uint32 = { type: 'integer', minimum: 0, maximum: 4_294_967_295 };
const int32 = { type: 'integer', minimum: -2147483648, maximum: 2147483647 };
const text = (maxLength) => ({ type: 'string', maxLength, default: '' });
const missionEnumSchema = (values) => ({ anyOf: [
  { type: 'string', enum: Object.keys(values) }, { type: 'integer', enum: Object.values(values) }
] });

const cooldownSchema = {
  tags: ['missions'],
  summary: 'A station\'s mission cooldown',
  description: 'Whether the mission board of one origin station is shut to the pilot, by a cooldown or a station lockout, and until when.',
  security: SECURITY,
  response: cooldownResponses,
  querystring: {
    type: 'object',
    required: ['originId'],
    properties: { originId: { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN } }
  }
};

// A `MissionOffer` (eotha-contracts `rtse/v1/mission.proto`) as proto-JSON, signed by the engine.
// Proto-JSON may omit a field holding its zero value (a survey's `required_berths`, say), so those
// default to it; the fields no genuine offer leaves at zero are required. Unknown fields are
// dropped, so only what the engine signed is ever stored.
const offerSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['mission_id', 'type', 'origin_station_id', 'origin_system_h3', 'offered_at_ms', 'expires_at_ms', 'pilot_id', 'signature'],
  properties: {
    mission_id: { type: 'string', pattern: UUID_PATTERN.source },
    type: { type: 'string', enum: Object.keys(MISSION_TYPES) },
    title: text(512),
    description: text(4096),
    origin_station_id: { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN },
    origin_system_h3: { type: 'string', pattern: H3_PATTERN },
    destination_station_id: text(256),
    destination_system_h3: text(256),
    destination_node_h3: text(256),
    destination_lat: { type: 'number', default: 0 },
    destination_lng: { type: 'number', default: 0 },
    distance_hexes: { ...uint32, default: 0 },
    required_berths: { ...uint32, default: 0 },
    duration_limit_ms: { ...uint, default: 0 },
    reward_credits: { type: 'integer', minimum: 0, maximum: MAX_REWARD_CREDITS, default: 0 },
    reputation_change: { ...int32, default: 0 },
    faction_id: text(256),
    expires_at_ms: uint,
    offered_at_ms: uint,
    pilot_id: { type: 'string', minLength: 1, maxLength: 256 },
    signature: { type: 'string', pattern: SIGNATURE_B64_PATTERN },
    // GATHER only: the engine signs them for that type alone, so they are left out otherwise, and an
    // offer of that type missing one never verifies.
    resource_type: { type: 'string', maxLength: 256 },
    min_grade: uint32,
    quantity_m3: uint32,
    source_body_id: { type: 'string', maxLength: 256 },
    source_system_h3: { type: 'string', maxLength: 256 },
    source_node_h3: { type: 'string', maxLength: 256 },
    source_lat: { type: 'number' },
    source_lng: { type: 'number' },
    visibility: missionEnumSchema(MISSION_VISIBILITIES),
    archetype: missionEnumSchema(MISSION_ARCHETYPES),
    opposed_faction_id: { type: 'string', maxLength: 256 },
    opposed_reputation_change: int32,
    clandestine_bonus_credits: { type: 'integer', minimum: 0, maximum: MAX_REWARD_CREDITS },
    carries_contraband_or_operative: { type: 'boolean' },
    required_flying_colors_faction_id: { type: 'string', maxLength: 256 },
    // A classified offer, issued for a mission unlock voucher (see POST /game/intel/gather): both or neither, and the
    // signature covers them. The route redeems the voucher with them.
    unlock_voucher_nonce: { type: 'string', pattern: '^([A-Za-z0-9+/]{22}==)?$' },
    intel_lead_id: { type: 'string', maxLength: 256 },
    // Assault offers only: the standing the engine signed, and the hull tier it recommends, which it does not sign and
    // which decides nothing here.
    required_standing_score: int32,
    recommended_ship_tier: { type: 'integer', minimum: 0, maximum: 5 }
  }
};

// `dockedReceipt` is optional here on purpose: the route answers its absence with the coded 403
// `docked_receipt_required` rather than a generic schema 400. A survivor passage needs none (isAcceptedInFlight).
const acceptSchema = {
  tags: ['missions'],
  summary: 'Accept a mission',
  description: 'Accepts an offer the engine signed. `offer` is relayed unchanged; `dockedReceipt` proves the pilot is docked at its origin (a survivor passage accepted in flight needs none). Refusals are coded: see each status.',
  security: SECURITY,
  response: acceptResponses,
  body: {
    type: 'object',
    required: ['offer'],
    properties: { offer: offerSchema, dockedReceipt: dockedReceiptSchema }
  }
};

// The offers of the open mission board, to say what the crew think of each before one is taken. The answer decides
// nothing, so no signature is checked.
const crewOpinionsSchema = {
  tags: ['missions'],
  summary: 'What the crew think of offered missions',
  description: 'For each offer, in order, every working crew member aboard (morale above 0, not held by customs, not on standby): whether they like it, why, and the morale that accepting it and completing it on time, undetected, without a bribe and paid in full would move them by, before the 0 to 100 limit; the reasons end at the loss that would make the member resign. Berth friction and cohesion, the same for every mission, are left out. Changes nothing; no docked receipt is needed and no signature is checked.',
  security: SECURITY,
  response: crewOpinionsResponses,
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['offers'],
    properties: { offers: { type: 'array', minItems: 1, maxItems: CREW_OPINIONS_MAX_OFFERS, items: offerSchema } }
  }
};

// `missionId` names the held mission to abandon; it may be left out while only one is held. A
// `dockedReceipt` says where the ship is docked, which decides a passage's terms (see the route).
const abandonSchema = {
  tags: ['missions'],
  summary: 'Abandon a mission',
  description: 'Drops a held mission and applies what abandoning it costs; nothing for a free cancel (abandon_terms.missions[].free_cancel of GET /game/missions/active). Passengers abandoned away from their origin stay aboard as hostages. `missionId` is needed when more than one mission is held. A docked receipt is optional. A mission already closed as expired is refused with mission_expired.',
  security: SECURITY,
  response: abandonResponses,
  body: {
    type: ['object', 'null'],
    additionalProperties: false,
    properties: { missionId: { type: 'string', pattern: UUID_PATTERN.source }, dockedReceipt: dockedReceiptSchema }
  }
};

// `missionId` names the abandoned passage whose hostages to drop. The receipt is optional here for the
// same reason as on accept: its absence is answered with a coded 403.
const disembarkSchema = {
  tags: ['missions'],
  summary: 'Put hostages ashore',
  description: 'Releases the passengers of an abandoned passage at the station the docked receipt names, charging the standing penalty. `result` names the outcome, refusals included.',
  security: SECURITY,
  response: disembarkResponses,
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['missionId'],
    properties: { missionId: { type: 'string', pattern: UUID_PATTERN.source }, dockedReceipt: dockedReceiptSchema }
  }
};

// A `CustomsSeizureClaim` the engine signed when customs captured the pilot, relayed from the frame that ended
// the docking. The claim is the whole body: the capture is proved by its signature alone.
const seizureSchema = {
  tags: ['missions'],
  summary: 'Settle a customs seizure',
  description: 'Applies a capture by customs the engine signed: the fine, the lost mission, standing, damage, crew morale and lockouts. A repeat of the same capture applies nothing and answers the first result.',
  security: SECURITY,
  response: seizureResponses,
  body: { type: 'object', required: ['claim'], additionalProperties: false, properties: { claim: customsSeizureSchema } }
};

// Tolerated RTSE/meta clock skew for completion timestamps.
const MAX_FUTURE_SKEW_MS = 60_000;
const OVERFLOW = Symbol('credit-overflow');

const completeSchema = {
  tags: ['missions'],
  summary: 'Complete a mission',
  description: 'Settles a completion claim the engine signed: pay less the crew\'s share, captain XP, standing and, for a gather mission, the delivered cargo. A claim completed in time also settles a mission since closed as expired, unless its hostages were dropped or customs seized it.',
  security: SECURITY,
  response: completeResponses,
  body: {
    type: 'object',
    required: ['claim'],
    properties: {
      // Take the mission's pay as the pilot's whole and owe the crew their cut (see deferCrewPay).
      deferCrewPay: { type: 'boolean', default: false },
      dockedReceipt: dockedReceiptSchema,
      claim: {
        type: 'object',
        required: [
          'missionId', 'playerShipId', 'destinationStationId', 'acceptedAtMs', 'completedAtMs',
          'durationTakenMs', 'rewardCredits', 'reputationChange', 'signature'
        ],
        properties: {
          missionId: { type: 'string', minLength: 1, maxLength: 256 },
          playerShipId: { type: 'string', minLength: 1, maxLength: 256 },
          destinationStationId: { type: 'string', minLength: 1, maxLength: 256 },
          acceptedAtMs: uint,
          completedAtMs: uint,
          durationTakenMs: uint,
          rewardCredits: { type: 'integer', minimum: 0, maximum: MAX_REWARD_CREDITS },
          reputationChange: int32,
          signature: { type: 'string', minLength: 1, maxLength: 512 },
          wasDetected: { type: 'boolean', default: false },
          exposureScoreMilli: { type: 'integer', minimum: 0, maximum: 100_000, default: 0 },
          opposedReputationChange: { ...int32, default: 0 },
          bribePaidCredits: { type: 'integer', minimum: 0, maximum: MAX_REWARD_CREDITS, default: 0 },
          // Above 0 on a withdrawn assault run's claim only (see the route): the wave the pilot withdrew after.
          withdrawnAfterWave: { type: 'integer', minimum: 0, maximum: 2_147_483_647, default: 0 },
          // The cargo suffix of a GATHER claim, and of no other (see `settle`): the engine's position
          // in the pilot's cargo history and the whole hold after the delivered ore left it.
          leaseId: { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN },
          sessionId: { type: 'string', pattern: DOCKED_ENTITY_ID_PATTERN },
          cargoSeq: uint,
          remaining: { type: 'array', maxItems: CARGO_MAX_LOTS, items: cargoLotSchema }
        }
      }
    }
  }
};

// The offer's signature covers the coordinates' exact bits, so they are also stored as text beside
// the offer and restored on the way out: rows written under Prisma 6 can hold JSON numbers an ulp
// off. A gather offer's source coordinates are signed doubles too.
const toStoredOffer = (offer) => ({
  ...offer,
  exact_destination: [String(offer.destination_lat), String(offer.destination_lng)],
  ...(isGather(offer) && { exact_source: [String(offer.source_lat), String(offer.source_lng)] })
});

const LEGACY_MESSAGE = 'Your previous mission was cancelled because the mission format changed. Nothing was charged; accept a new mission.';

const EXPIRED_MESSAGE = 'This mission ran out of time to be handed in and was closed, at the same standing cost as abandoning it.';
const EXPIRED_HOSTAGE_MESSAGE = ' Its passengers are still aboard until you drop them off.';
// Answered for an abandon that names a mission closed as expired, or a claim for one that cannot be reopened.
const EXPIRED_REFUSAL = Object.freeze({ error: 'This mission expired and has been closed.', code: 'mission_expired' });

// An expired mission (its AbandonedMission row) as GET /missions/active lists it among the cancelled ones.
const expiredCancellation = (row, nowMs) => {
  const hostage = row.hostageBerths > 0;
  return {
    mission_id: row.missionId,
    reason: 'expired',
    message: hostage ? EXPIRED_MESSAGE + EXPIRED_HOSTAGE_MESSAGE : EXPIRED_MESSAGE,
    // A disembark since has replaced the close's own change, which for a passage was none.
    reputation_change: row.reason === 'hostage_returned' ? 0 : row.reputationLoss,
    ...(hostage && { hostage: hostageState(row, nowMs) })
  };
};

const isGather = (offer) => offer.type === 'MISSION_TYPE_GATHER';
// The mission types whose XP a charting and research pilot quirk raises.
const RESEARCH_TYPES = ['MISSION_TYPE_CHARTING', 'MISSION_TYPE_RESEARCH'];
// The pilot quirk or captain skill term that raises a payout of each type; a type without one has none.
const PAYOUT_TERMS = Object.freeze({
  MISSION_TYPE_PASSAGE: 'passagePayoutMult',
  MISSION_TYPE_RESCUE_PASSAGE: 'passagePayoutMult',
  MISSION_TYPE_RESEARCH: 'researchPayoutMult',
  MISSION_TYPE_CHARTING: 'chartingPayoutMult',
  MISSION_TYPE_GATHER: 'gatherPayoutMult',
  MISSION_TYPE_CONVOY_ESCORT: 'combatPayoutMult',
  MISSION_TYPE_BOUNTY: 'combatPayoutMult',
  MISSION_TYPE_BORDER_SKIRMISH: 'combatPayoutMult',
  MISSION_TYPE_OPEN_ASSAULT: 'combatPayoutMult'
});
const payoutTermOf = (type) => PAYOUT_TERMS[type] ?? null;
const CARGO_SUFFIX = ['leaseId', 'sessionId', 'cargoSeq', 'remaining'];

const lockoutsSchema = {
  tags: ['missions'],
  summary: 'Station lockouts and guild bans',
  description: 'The station lockouts and guild bans still running against the pilot.',
  security: SECURITY,
  response: lockoutsResponses
};

const activeSchema = {
  tags: ['missions'],
  summary: 'The missions the pilot holds',
  description: 'The missions held, the limit of each type, what abandoning would cost, the recently completed missions and the hostages aboard. Missions stored in a format no longer supported are cancelled by this read and listed. A mission past its last hand-in is closed as expired, by this or any other request that reads the missions held, and listed once by this read, which then answers a `token`: use it from now on.',
  security: SECURITY,
  response: activeResponses
};

export default async function missionsRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  // `db` is the Prisma client or an open transaction.
  async function cooldownRemainingMs(db, playerId, stationId, nowMs) {
    const row = await db.missionCooldown.findUnique({
      where: { playerId_originStationId: { playerId, originStationId: stationId } }
    });
    if (!row) return 0;
    const endsAt = row.availableAt?.getTime() ?? row.completedAt.getTime() + MISSION_COOLDOWN_MS;
    return Math.max(0, endsAt - nowMs);
  }

  // `tx` is an open transaction holding the pilot's lock. Starts a cooldown of `durationMs` at the
  // station, never ending one already running there sooner.
  async function startCooldown(tx, playerId, stationId, nowMs, durationMs) {
    const availableAt = new Date(nowMs + Math.max(durationMs, await cooldownRemainingMs(tx, playerId, stationId, nowMs)));
    await tx.missionCooldown.upsert({
      where: { playerId_originStationId: { playerId, originStationId: stationId } },
      update: { completedAt: new Date(nowMs), availableAt },
      create: { playerId, originStationId: stationId, completedAt: new Date(nowMs), availableAt }
    });
  }

  // `db` is the Prisma client or an open transaction. The origin stations whose free cancel the pilot has used within
  // FREE_CANCEL_INTERVAL_MS.
  async function freeCancelSpentStations(db, playerId, nowMs) {
    const rows = await db.abandonedMission.findMany({
      where: { playerId, reason: FREE_CANCEL_REASON, abandonedAt: { gt: new Date(nowMs - FREE_CANCEL_INTERVAL_MS) } },
      select: { originStationId: true }
    });
    return new Set(rows.map((row) => row.originStationId));
  }

  // `db` is the Prisma client or an open transaction. The pilot's mission rows, oldest first, split
  // into the missions held and the legacy rows.
  async function missionRows(db, playerId) {
    const rows = await db.playerMission.findMany({ where: { playerId }, orderBy: [{ acceptedAt: 'asc' }, { id: 'asc' }] });
    return { held: rows.filter((row) => !isLegacyRow(row)), legacy: rows.filter(isLegacyRow) };
  }

  const deleteRows = (db, rows) =>
    rows.length ? db.playerMission.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } }) : null;

  // The pilot's active missions, oldest first, and the legacy ones this read cancelled.
  async function loadActive(request) {
    const playerId = request.user.sub;
    let rows = await missionRows(prisma, playerId);
    // The expired missions are closed first, so none is answered as held.
    if (await closeExpiredMissions(prisma, playerId, rows.held)) rows = await missionRows(prisma, playerId);
    const { held, legacy } = rows;
    await deleteRows(prisma, legacy);
    return {
      missions: held.map((row) => toActiveMission(playerId, fromStoredOffer(row.offer), row.acceptedAt)),
      cancelled: legacy.map((row) => ({ mission_id: row.missionId, reason: 'format_changed', message: LEGACY_MESSAGE }))
    };
  }

  const fail = (status, error, extra = {}) => ({ failure: { status, body: { error, ...extra } } });
  const conflict = (reply, error) => reply.code(409).send({ error });

  // The reissued token carrying the ship's new passenger count and `factions`, the pilot's factions
  // claim after any standing change (the one read under the lock by default).
  const tokenFor = (request, ship, passengersAboard, factions = ship.factions) =>
    reissueToken(fastify, request, toLoadout(ship.id, ship.components, passengersAboard, ship.traits, ship.crew).ship_attributes, factions);

  fastify.get('/missions/cooldown', { schema: cooldownSchema, config: { docked: 'none' } }, async (request) => {
    const nowMs = Date.now();
    const cooldownMs = await cooldownRemainingMs(prisma, request.user.sub, request.query.originId, nowMs);
    // A station lockout shuts the station's board as a cooldown does, and is reported beside it.
    const lockout = await stationLockoutRefusal(prisma, request.user.sub, request.query.originId, nowMs);
    const remainingMs = Math.max(cooldownMs, lockout?.remaining_ms ?? 0);
    return remainingMs > 0
      ? { active: true, remaining_ms: remainingMs, available_at_ms: nowMs + remainingMs, ...(lockout && { locked_out: true }) }
      : { active: false, remaining_ms: 0, available_at_ms: 0 };
  });

  // The pilot's station lockouts (customs captures' and combat crimes') still running, by station: each refuses that
  // station's docking services and mission board (see POST /missions/seizure). `guild_bans` are the guild bans still
  // running (eotha-contracts 1.47.0), by guild: each bars every shipyard of the guild.
  fastify.get('/missions/lockouts', { schema: lockoutsSchema, config: { docked: 'none' } }, async (request) => {
    const nowMs = Date.now();
    const bans = await activeGuildBans(prisma, request.user.sub, nowMs);
    return {
      lockouts: await activeLockouts(prisma, request.user.sub, nowMs),
      guild_bans: bans.map((ban) => ({
        guild_id: ban.guildId,
        offences: ban.offences,
        until_ms: ban.until.getTime(),
        remaining_ms: ban.until.getTime() - nowMs
      }))
    };
  });

  fastify.post('/missions/accept', { schema: acceptSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const { offer, dockedReceipt } = request.body;
    const nowMs = Date.now();

    // Stateless checks first, so a refusal changes nothing.
    // 1. The engine made this offer, to this pilot. Every field is signed, so nothing in it is the client's.
    if (offer.pilot_id !== playerId || !verifyMissionOffer(offer, fastify.claimKey.key)) {
      return reply.code(403).send({ error: 'The mission offer is not valid for this pilot.', code: 'mission_offer_invalid' });
    }
    // A survivor passage is offered at the wreck, so it is accepted in flight (isAcceptedInFlight).
    const inFlight = isAcceptedInFlight(offer.type);
    // 2. The offer is current; a survivor passage only within its accept window, whatever expiry it carries.
    if (offer.offered_at_ms > nowMs + MAX_OFFER_FUTURE_SKEW_MS || nowMs > offer.expires_at_ms
        || (inFlight && nowMs > offer.offered_at_ms + RESCUE_PASSAGE_ACCEPT_WINDOW_MS)) {
      return reply.code(410).send({ error: 'The mission offer has expired.', code: 'mission_offer_expired' });
    }
    // 3. The pilot is docked at the offer's origin right now, as the engine vouches. A survivor passage's
    // origin is the wreck, no dock: it needs no receipt, any one sent is not read, and no station locks it out.
    if (!inFlight) {
      if (!dockedReceipt) {
        return reply.code(403).send({
          error: 'Accepting a mission requires a docked receipt from the engine.',
          code: 'docked_receipt_required'
        });
      }
      const refusal = await dockedReceiptRefusal(dockedReceipt, {
        pilotId: playerId,
        publicKey: fastify.claimKey.key,
        db: prisma,
        nowMs,
        log: request.log
      });
      if (refusal) return reply.code(403).send(refusal);
      if (dockedReceipt.dockedEntityId !== offer.origin_station_id || dockedReceipt.systemH3 !== offer.origin_system_h3) {
        return reply.code(403).send({ error: 'Missions can only be accepted while docked where they are offered.', code: 'not_docked_at_origin' });
      }

      // A station that has locked the pilot out offers it nothing, and the guild shipyard nothing until its berth is paid.
      const gated = await dockedGateRefusal(request, prisma, dockedReceipt, { nowMs });
      if (gated) return reply.code(gated[0]).send(gated[1]);
    }

    // Before the limits are counted, so an expired mission's slot and berths are free at once.
    await closeExpiredMissions(prisma, playerId);

    // Never earlier than the offer was made: the engine refuses the claim otherwise.
    const acceptedAt = new Date(Math.max(nowMs, offer.offered_at_ms));

    // The player rules, the mission and the boarding commit or roll back together.
    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      // The lock serialises this count with every other accept of the pilot's.
      const { held, legacy } = await missionRows(tx, playerId);
      if (held.some((row) => row.missionId === offer.mission_id)) {
        return fail(409, 'This mission is already active.', { code: 'mission_already_active' });
      }
      // A classified offer is redeemed once, with the unexpired voucher the pilot gathered it with (POST /game/intel/gather).
      let unlock = null;
      if (isClassified(offer)) {
        // Gathering never learns the mission (the engine redacts the lead), so the unlock is the one for the offer's lead.
        unlock = await tx.playerMissionUnlock.findUnique({ where: { playerId_intelId: { playerId, intelId: offer.intel_lead_id } } });
        if (!unlock || !MISSION_UNLOCK_CATEGORIES.includes(unlock.category) || !Buffer.from(unlock.voucherNonce).equals(Buffer.from(offer.unlock_voucher_nonce, 'base64'))) {
          return fail(403, 'You hold no intel unlock for this classified mission.', { code: 'intel_unlock_required' });
        }
        if (unlock.isAccepted) return fail(409, 'This intel unlock has already been used.', { code: 'intel_unlock_used' });
        if (unlock.expiresAt.getTime() <= nowMs) return fail(410, 'This intel unlock has expired.', { code: 'intel_unlock_expired' });
        // A mission is redeemed through one unlock only, however many leads the pilot gathered for it.
        if (await tx.playerMissionUnlock.findFirst({ where: { playerId, missionId: offer.mission_id }, select: { id: true } })) {
          return fail(409, 'You have already redeemed an intel unlock for this mission.', { code: 'mission_already_unlocked' });
        }
      }
      if (isCovert(offer) && held.some((row) => isCovert(row.offer))) {
        return fail(409, 'At most one covert mission can be held at once. Complete or abandon it first.', {
          code: 'covert_mission_limit_reached', limit: 1
        });
      }
      const heldOffers = held.map((row) => row.offer);
      if (isAssault(offer.type) && heldOffers.some((other) => isAssault(other.type))) {
        return fail(409, 'At most one assault mission can be held at once. Complete or abandon it first.', {
          code: 'mission_limit_reached', type: offer.type, limit: 1
        });
      }
      const sharedSlots = quirkSum(ship.traits, 'sharedMissionSlots');
      if (!underMissionLimit(heldOffers, offer.type, sharedSlots)) {
        const limit = missionLimits(heldOffers, sharedSlots)[offer.type];
        return fail(409, `At most ${limit} missions of this type can be held at once. Complete or abandon one first.`, {
          code: 'mission_limit_reached',
          type: offer.type,
          limit
        });
      }
      const remainingMs = inFlight ? 0 : await cooldownRemainingMs(tx, playerId, offer.origin_station_id, nowMs);
      if (remainingMs > 0) return fail(409, 'Station is on cooldown.', { code: 'origin_on_cooldown', remaining_ms: remainingMs });
      const completed = await tx.completedMission.findUnique({
        where: { playerId_missionId: { playerId, missionId: offer.mission_id } }
      });
      if (completed) return fail(409, 'Mission has already been completed.', { code: 'mission_already_completed' });
      // A mission customs seized stays failed, as an abandoned one stays abandoned.
      const seized = await tx.customsSeizure.findFirst({ where: { playerId, missionId: offer.mission_id } });
      if (seized) return fail(409, 'This mission failed a customs inspection and cannot be accepted again.', { code: 'mission_failed_inspection' });
      // An abandoned mission stays abandoned, so its offer cannot be taken and dropped again.
      const abandoned = await tx.abandonedMission.findUnique({
        where: { playerId_missionId: { playerId, missionId: offer.mission_id } }
      });
      if (abandoned) return fail(409, 'This mission was abandoned and cannot be accepted again.', { code: 'mission_abandoned' });

      // An assault is given only to a pilot who stands high enough with its sponsor, by the score the engine signed.
      if (isAssault(offer.type)) {
        const required = offer.required_standing_score ?? 0;
        const standing = (await standingsOf(tx, playerId))[offer.faction_id] ?? 0;
        if (standing < required) {
          return fail(403, `This mission needs a standing of ${required} with its sponsor (yours is ${standing}).`, {
            code: 'mission_standing_too_low', factionId: offer.faction_id, requiredStanding: required, standing
          });
        }
      }

      // Active crew occupy berths too, as the engine counts them.
      const attributes = computeShipAttributes(ship.components, ship.passengersAboard, ship.traits, ship.crew);
      // A convoy escort, a bounty and an assault need working weapons, read from the ship as it stands now, never from
      // the offer.
      if (requiresArmedShip(offer.type) && !isArmed(attributes)) {
        const what = isAssault(offer.type) ? 'Assault' : offer.type === 'MISSION_TYPE_BOUNTY' ? 'Bounty' : 'Escort';
        return fail(403, `${what} missions need an armed ship.`, { code: 'armed_ship_required' });
      }
      const available = freeBerths(attributes);
      if (offer.required_berths > available) {
        return fail(400, 'Ship has insufficient free passenger berths for this mission.', {
          code: 'insufficient_berths',
          available_berths: available
        });
      }

      // Accepted in flight, the ship docked nowhere.
      const dock = inFlight ? { ship, docking: { applied: false } } : await recordCrewDock(tx, ship, dockedReceipt);
      await deleteRows(tx, legacy);
      await tx.playerMission.create({
        data: {
          playerId,
          missionId: offer.mission_id,
          originStationId: offer.origin_station_id,
          offer: toStoredOffer(offer),
          acceptedAt
        }
      });
      if (unlock) await tx.playerMissionUnlock.update({ where: { id: unlock.id }, data: { isAccepted: true, missionId: offer.mission_id } });
      const passengersAboard = attributes.passengers_aboard + offer.required_berths;
      await tx.spaceship.update({ where: { id: ship.id }, data: { passengersAboard } });
      // The crew as it now stands: a covert contract costs the By-the-Book their morale, and a Loyalist
      // sent against its home faction loses its capabilities for as long as the mission is held.
      const accepted = await recordCovertAcceptance(tx, ship.id, ship.traits, isCovert(offer));
      return {
        ship: { ...dock.ship, crew: accepted.crew }, passengersAboard, docking: dock.docking,
        crewMorale: accepted.effects
      };
    });

    if (outcome.failure) return reply.code(outcome.failure.status).send(outcome.failure.body);
    return { active: toActiveMission(playerId, offer, acceptedAt),
      ...(outcome.docking.applied && { docking: outcome.docking }),
      ...(outcome.docking.departed?.length && { departed_crew: outcome.docking.departed }),
      ...(outcome.crewMorale.length > 0 && { crew_morale: outcome.crewMorale }),
      token: await tokenFor(request, outcome.ship, outcome.passengersAboard) };
  });

  fastify.post('/missions/crew-opinions', { schema: crewOpinionsSchema, config: { docked: 'none' } }, async (request) => {
    const ship = await readActiveShip(prisma, request.user);
    return { missions: request.body.offers.map((offer) => ({ mission_id: offer.mission_id, crew: missionCrewOpinions(ship, offer) })) };
  });

  // `active` (the oldest mission) and `cancelled_mission` are kept for clients that hold one mission.
  fastify.get('/missions/active', { schema: activeSchema, config: { docked: 'none' } }, async (request) => {
    const { missions, cancelled } = await loadActive(request);
    const standings = await standingsOf(prisma, request.user.sub);
    const nowMs = Date.now();
    const spentStations = await freeCancelSpentStations(prisma, request.user.sub, nowMs);
    // The engine's board does not know what the pilot has finished; this lets the client mark those offers.
    const completed = await prisma.completedMission.findMany({
      where: { playerId: request.user.sub, completedAt: { gte: new Date(nowMs - COMPLETED_IDS_WINDOW_MS) } },
      orderBy: [{ completedAt: 'desc' }, { id: 'desc' }], take: COMPLETED_IDS_MAX, select: { missionId: true }
    });
    // Only a captain skill adds a mission slot, so the traits alone are enough here.
    const captain = await prisma.captain.findUnique({ where: { playerId: request.user.sub } });
    const limits = missionLimits(missions.map((mission) => mission.offer), quirkSum(captainTraits(captain), 'sharedMissionSlots'));
    const body = {
      missions, limits, abandon_terms: abandonTermsBody(missions, { spentStations, nowMs }),
      active: missions[0] ?? null, standings, completed_mission_ids: completed.map((row) => row.missionId)
    };
    // Passengers of abandoned passages still aboard, the contract's HostageState, until they disembark; and the
    // expired missions the client has not been told of, whichever request closed them.
    const abandoned = await prisma.abandonedMission.findMany({
      where: { playerId: request.user.sub, OR: [{ hostageBerths: { gt: 0 } }, { expiryUnread: true }] },
      orderBy: [{ abandonedAt: 'asc' }, { id: 'asc' }]
    });
    const hostages = abandoned.filter((row) => row.hostageBerths > 0).map((row) => hostageState(row, nowMs));
    if (hostages.length) body.hostages = hostages;
    const expired = abandoned.filter((row) => row.expiryUnread);
    if (expired.length) {
      cancelled.push(...expired.map((row) => expiredCancellation(row, nowMs)));
      // The client's token may still carry the berths and standings from before the close.
      const ship = await prisma.$transaction((tx) => lockActiveShip(tx, request.user));
      body.token = await tokenFor(request, ship, ship.passengersAboard);
      await prisma.abandonedMission.updateMany({ where: { id: { in: expired.map((row) => row.id) } }, data: { expiryUnread: false } });
    }
    return cancelled.length ? { ...body, cancelled_missions: cancelled, cancelled_mission: cancelled[0] } : body;
  });

  // Abandoning costs the sponsoring faction's reputation and starts a cooldown at the origin, by type
  // (ABANDON_TERMS), docked or not, and pays nothing, and the mission's berths (a survey's surveyor
  // too) empty. A survivor passage costs nothing and starts no cooldown: its survivors step off, at the next
  // dock as the engine sees it (it adopts the reissued token only while docked), never as hostages.
  // A passage is the exception: only cancelling it
  // while docked at its origin, where the passengers step back off, has those terms. Abandoned
  // anywhere else its passengers stay aboard as hostages, still in their berths and so blocking new
  // crew, at no cost and with no cooldown until POST /missions/disembark drops them. Either way the
  // crew whose quirk minds an abandon lose morale, except those customs hold (recordCrewAbandonment).
  // A free cancel (FREE_CANCEL_WINDOW_MS) is the exception to the costs: docked at the origin soon after accepting,
  // no standing, cooldown or morale is lost, once per station in FREE_CANCEL_INTERVAL_MS. A cooldown already running
  // there keeps running.
  fastify.post('/missions/abandon', { schema: abandonSchema, config: { docked: 'gated' } }, async (request, reply) => {
    const playerId = request.user.sub;
    const missionId = request.body?.missionId;
    const dockedReceipt = request.body?.dockedReceipt;
    const nowMs = Date.now();

    // A receipt is checked before any transaction, so a refused one changes nothing. The docking is then held to the
    // guild shipyard's berth like any docked service, though not to a station lockout: a locked-out pilot can still
    // abandon a mission. Without a receipt the abandon is in flight.
    if (dockedReceipt) {
      if (!fastify.claimKey) return fastify.requireClaimKey(request, reply);
      const refusal = await dockedReceiptRefusal(dockedReceipt, { pilotId: playerId, publicKey: fastify.claimKey.key, db: prisma, nowMs, log: request.log });
      if (refusal) return reply.code(403).send(refusal);
      const gated = await dockedGateRefusal(request, prisma, dockedReceipt, { nowMs, lockout: false });
      if (gated) return reply.code(gated[0]).send(gated[1]);
    }

    // With no mission named and one just closed, which one the pilot meant is unknown, so no other is dropped for it.
    if (await closeExpiredMissions(prisma, playerId) && missionId == null) return reply.code(400).send(EXPIRED_REFUSAL);

    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const { held, legacy } = await missionRows(tx, playerId);
      await deleteRows(tx, legacy);
      if (missionId == null && held.length > 1) {
        return fail(400, 'More than one mission is active; name the one to abandon.', { code: 'mission_id_required' });
      }
      const row = missionId == null ? held[0] : held.find((r) => r.missionId === missionId);
      if (!row) {
        return await closedAsExpired(tx, playerId, missionId ?? undefined)
          ? { failure: { status: 400, body: EXPIRED_REFUSAL } }
          : fail(404, 'No active mission to abandon.');
      }
      const { offer } = row;

      const atOrigin = dockedReceipt?.dockedEntityId === offer.origin_station_id && dockedReceipt.systemH3 === offer.origin_system_h3;
      // Decided under the pilot's lock, so of two quick cancels at a station only one is free.
      const free = atOrigin && nowMs <= freeCancelEndsAtMs(offer, row.acceptedAt.getTime())
        && !(await freeCancelSpentStations(tx, playerId, nowMs)).has(row.originStationId);
      const reason = free ? FREE_CANCEL_REASON : atOrigin ? 'in_port_origin' : dockedReceipt ? 'in_port_dock' : 'in_flight';
      // The terms GET /missions/active states beforehand (abandon_terms). A mission tied to no faction costs no
      // standing to abandon (missionFaction).
      const { hostage, factionId, reputationLoss, cooldownMs } = abandonOutcome(offer, atOrigin, free);

      const passengersAboard = await abandonHeldMission(tx, {
        playerId, ship, row, outcome: { hostage, factionId, reputationLoss }, reason, abandonedAtMs: nowMs
      });
      if (cooldownMs > 0) await startCooldown(tx, playerId, row.originStationId, nowMs, cooldownMs);
      const dock = dockedReceipt ? await recordCrewDock(tx, ship, dockedReceipt) : { ship };
      // The crew as stored now: a Loyalist's capabilities return with the mission that turned them off gone.
      const abandoned = free
        ? { crew: await activeCrewOf(tx, ship.id), effects: [] }
        : await recordCrewAbandonment(tx, ship.id, ship.traits, factionId);
      return {
        ship: { ...dock.ship, crew: abandoned.crew },
        docking: dock.docking,
        crewMorale: abandoned.effects,
        hostage: hostage ? hostageState({ missionId: row.missionId, abandonedAt: new Date(nowMs), hostageBerths: offer.required_berths }, nowMs) : null,
        passengersAboard,
        missionId: row.missionId,
        reputationChange: reputationLoss,
        standings: await standingsOf(tx, playerId),
        factions: await factionsClaim(tx, playerId)
      };
    });
    if (outcome.failure) return reply.code(outcome.failure.status).send(outcome.failure.body);
    // `mission_id`, `outcome` and `reputation_change` are the contract's MissionAbandonResponse.
    return {
      abandoned: true,
      mission_id: outcome.missionId,
      outcome: outcome.hostage ? 'MISSION_ABANDON_OUTCOME_HOSTAGE' : 'MISSION_ABANDON_OUTCOME_CANCELLED',
      reputation_change: outcome.reputationChange,
      ...(outcome.hostage && { hostage: outcome.hostage }),
      standings: outcome.standings,
      ...(outcome.crewMorale.length > 0 && { crew_morale: outcome.crewMorale }),
      ...(outcome.docking?.applied && { docking: outcome.docking }),
      ...(outcome.docking?.departed?.length && { departed_crew: outcome.docking.departed }),
      token: await tokenFor(request, outcome.ship, outcome.passengersAboard, outcome.factions)
    };
  });

  // Drops the hostages of an abandoned passage, which needs the pilot docked at a station or outpost
  // (a signed receipt). The faction that sponsored the mission is charged the base penalty by where they
  // step off (HOSTAGE_BASE_PENALTY) and the time penalty accrued since the abandon, and the berths free.
  // `result` is the contract's DisembarkResult; a refusal changes nothing (an expired mission is closed whatever the answer).
  const disembarkFailure = (status, result, error, code) => fail(status, error, { result, ...(code && { code }) });
  fastify.post('/missions/disembark', { schema: disembarkSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const { missionId, dockedReceipt } = request.body;
    const nowMs = Date.now();

    if (!dockedReceipt) {
      return reply.code(403).send({
        error: 'Disembarking requires a docked receipt from the engine.',
        code: 'docked_receipt_required',
        result: 'DISEMBARK_RESULT_RECEIPT_INVALID'
      });
    }
    const refusal = await dockedReceiptRefusal(dockedReceipt, { pilotId: playerId, publicKey: fastify.claimKey.key, db: prisma, nowMs, log: request.log });
    if (refusal) {
      const result = refusal.code === 'docked_receipt_expired' ? 'DISEMBARK_RESULT_RECEIPT_EXPIRED' : 'DISEMBARK_RESULT_RECEIPT_INVALID';
      return reply.code(403).send({ ...refusal, result });
    }
    // A station that has locked the pilot out takes no hostages off them, and the guild shipyard none until its berth is paid.
    const gated = await dockedGateRefusal(request, prisma, dockedReceipt, { nowMs });
    if (gated) return reply.code(gated[0]).send(gated[1]);

    // An expired passage's party is a hostage party once it is closed.
    await closeExpiredMissions(prisma, playerId);

    const outcome = await prisma.$transaction(async (tx) => {
      const ship = await lockActiveShip(tx, request.user);
      const row = await tx.abandonedMission.findUnique({ where: { playerId_missionId: { playerId, missionId } } });
      if (!row) {
        // A mission still held or already paid is real but not a hostage state.
        const live = (await tx.playerMission.findFirst({ where: { playerId, missionId } }))
          || (await tx.completedMission.findUnique({ where: { playerId_missionId: { playerId, missionId } } }));
        return live
          ? disembarkFailure(409, 'DISEMBARK_RESULT_NOT_HOSTAGE', 'The mission is not in the hostage state.', 'not_hostage')
          : disembarkFailure(404, 'DISEMBARK_RESULT_UNKNOWN_MISSION', 'No mission with this id.', 'unknown_mission');
      }
      if (row.hostageBerths <= 0) {
        return disembarkFailure(409, 'DISEMBARK_RESULT_NOT_HOSTAGE', 'The mission is not in the hostage state.', 'not_hostage');
      }

      const place = disembarkPlace(row, dockedReceipt);
      const minutes = hostageMinutes(row, nowMs);
      const base = basePenalty(place);
      const time = accruedPenalty(minutes);
      // Hostages of a passage tied to no faction cost no standing (missionFaction).
      const sponsored = isMissionSponsor(row.factionId);
      const reputationChange = sponsored ? -(base + time) : 0;
      if (sponsored) {
        await adjustReputation(tx, playerId, row.factionId, reputationChange, {
          reason: LEDGER_REASONS.HOSTAGE_DISEMBARKED,
          missionId: row.missionId
        });
      }
      await tx.abandonedMission.update({
        where: { id: row.id },
        data: { hostageBerths: 0, hostageMinutes: minutes, reputationLoss: reputationChange, reason: 'hostage_returned' }
      });
      const passengersAboard = unboarded(ship, row.hostageBerths);
      await tx.spaceship.update({ where: { id: ship.id }, data: { passengersAboard } });
      const dock = await recordCrewDock(tx, ship, dockedReceipt);
      return {
        ship: dock.ship,
        docking: dock.docking,
        passengersAboard,
        missionId: row.missionId,
        place,
        base,
        time,
        minutes,
        reputationChange,
        standings: await standingsOf(tx, playerId),
        factions: await factionsClaim(tx, playerId)
      };
    });
    if (outcome.failure) return reply.code(outcome.failure.status).send(outcome.failure.body);
    return {
      result: 'DISEMBARK_RESULT_SUCCESS',
      mission_id: outcome.missionId,
      place: outcome.place,
      base_penalty: outcome.base,
      time_penalty: outcome.time,
      hostage_minutes: outcome.minutes,
      reputation_change: outcome.reputationChange,
      standings: outcome.standings,
      ...(outcome.docking?.applied && { docking: outcome.docking }),
      ...(outcome.docking?.departed?.length && { departed_crew: outcome.docking.departed }),
      token: await tokenFor(request, outcome.ship, outcome.passengersAboard, outcome.factions)
    };
  });

  // A claim that paid a customs bribe (`bribePaidCredits` above 0) settles as a saved mission: the bribe comes out
  // of the pilot's credits, the engine signed no clandestine bonus for it, the sponsor's reputation gain is
  // BRIBE_SAVED_REP_MULTIPLIER of the signed one, the rival and the inspecting station lose nothing, and the
  // Captain and crew earn full XP. The ledger row records the bribe. From eotha-contracts 1.57.0 the engine also
  // delivers each bribe itself (src/lib/customs-bribe.js), so the claim charges only what it signs above the mission's
  // bribe claims already settled: nothing once they cover it. It takes that from the balance after the payout, down to zero;
  // a shortfall is not owed. Whatever the completion claim signs, the unpaid rest
  // of the mission's settled bribe claims comes out of what the mission leaves the pilot (collectBribeShortfall).
  //
  // Returns `{ credits, payout, reputationChange, standings, factions, ship, passengersAboard, captain, clandestineBonusCredits }` (`payout` the crew's split of the reward, see deductCrewRevenueShare; plus the stored `lots` for a gather claim), null
  // if the mission was already settled or is no longer held, `{ refusal }` (a cargo 409; nothing changed) if a gather
  // claim's cargo record cannot be credited, or OVERFLOW (mission left active, nothing changed) if
  // the payout would overflow credits.
  async function settle(request, active, claim, deferred = false) {
    const playerId = request.user.sub;
    const stationId = active.offer.origin_station_id;
    const missionId = active.mission_id;
    const bribe = claim.bribePaidCredits;
    // A withdrawn assault run: its claim signs part of the pay and standing, which are settled as any claim's.
    const withdrawnAfterWave = claim.withdrawnAfterWave;

    try {
      return await prisma.$transaction(async (tx) => {
        await lockPilot(tx, playerId);
        await reopenExpiredMission(tx, playerId, missionId);
        const ship = await lockActiveShip(tx, request.user);
        // A gather claim also carries the pilot's hold after the delivered ore left it. It is stored
        // only for a mission that is still held and unpaid, so a refused claim stores nothing, and
        // under the cargo fencing rule that governs manifests and sales: a superseded claim pays
        // nothing and leaves the ore in the stored hold.
        let lots;
        if (isGather(active.offer)) {
          const done = await tx.completedMission.findUnique({ where: { playerId_missionId: { playerId, missionId } } });
          const held = await tx.playerMission.findFirst({ where: { playerId, missionId } });
          if (done || !held) return null;
          const write = await applyCargoWrite(tx, playerId, {
            leaseId: claim.leaseId,
            sessionId: claim.sessionId,
            seq: claim.cargoSeq,
            lots: toStoredLots(claim.remaining ?? [])
          });
          if (CARGO_REFUSALS[write.outcome]) throw { refusal: CARGO_REFUSALS[write.outcome] };
          ({ lots } = write.lease);
        }
        const { count } = await tx.playerMission.deleteMany({ where: { playerId, missionId } });
        if (count !== 1) return null;
        const factionId = missionFaction(active.offer);
        const covert = isCovert(active.offer);
        // A clean covert mission pays the active Smuggler's rate on its clandestine bonus: the credits
        // beyond the signed reward are paid (and shared with the crew) like the rest of it.
        const clandestineBonus = covert && !claim.wasDetected && bribe === 0
          ? clandestineBonusCredits(ship.crew, claim.rewardCredits, active.offer.clandestine_bonus_credits ?? 0) : 0;
        // C6_SHADOW_BROKER raises a covert mission's pay by a share of what the engine signed (its clean bonus included,
        // the Smuggler's extra not); then a pilot quirk or captain skill of the mission's type raises the whole, and the
        // crew's quirks (a promoted captain's among them) multiply with it, rounded once.
        const covertBonus = covert ? quirkCredits(claim.rewardCredits, ship.traits, 'covertPayoutMult') - claim.rewardCredits : 0;
        const crewMult = crewMissionPayoutMult(withCaptain(ship.crew, ship.traits), {
          covert, sponsorFactionId: factionId,
          vip: missionEnum(active.offer.archetype, MISSION_ARCHETYPES) === MISSION_ARCHETYPES.MISSION_ARCHETYPE_DIPLOMAT_ESCORT
        });
        const rewardCredits = quirkCredits((claim.rewardCredits + clandestineBonus + covertBonus) * crewMult, ship.traits, payoutTermOf(active.offer.type));
        // Read before the payout record below, which is what a bribe claim delivered later is charged against.
        const bribeCharge = await completionBribeCharge(tx, playerId, missionId, bribe);
        await tx.completedMission.create({
          data: {
            playerId, missionId, factionId: factionId ?? '', rewardCredits, reputationChange: factionId ? claim.reputationChange : 0,
            bribePaidCredits: bribe, withdrawnAfterWave
          }
        });
        if (active.offer.type === 'MISSION_TYPE_CHARTING') await recordOnboardingCharting(tx, playerId);
        // The crew aboard take their share of the reward; the pilot is credited the rest.
        // Guarded increment; throwing rolls back the mission delete and payout record.
        const payroll = await payrollCrewOf(tx, playerId, ship);
        const payout = deductCrewRevenueShare(payroll, ship.traits, rewardCredits, { deferred });
        const { credits: creditsBefore } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
        const credited = await changeCredits(tx, playerId, payout.netCredits, {
          reason: bribe > 0 ? CREDIT_REASONS.MISSION_BRIBED
            : withdrawnAfterWave > 0 ? CREDIT_REASONS.MISSION_WITHDRAWN : CREDIT_REASONS.MISSION,
          referenceId: missionId,
          where: { credits: { lte: MAX_REWARD_CREDITS - payout.netCredits } }
        });
        if (credited === null) throw OVERFLOW;
        // What the claim charges of the bribe is taken from the balance as the payout leaves it, down to zero and never
        // below, as for a delivered bribe claim: the mission completes and a shortfall is not owed.
        const bribeTaken = bribeCharge > 0
          ? await takeCredits(tx, playerId, bribeCharge, { reason: CREDIT_REASONS.CUSTOMS_BRIBE, referenceId: missionId })
          : 0;
        // The rest of the mission's delivered bribes comes out of what is left of its pay, never out of the balance the
        // pilot had before (which a fine garnished from the payout or the charge above may already have left nothing of).
        const { credits: creditsPaid } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
        const bribeShortfall = await collectBribeShortfall(
          tx, playerId, missionId, Math.min(payout.netCredits, creditsPaid - creditsBefore)
        );
        // The signed reputation, negative for a late enough completion, goes to the sponsor: a gain
        // for the faction whose colors the pilot flies is multiplied (withColorsBonus), and the active
        // Diplomat raises any gain and softens the harm to the rival.
        // A bribed mission earns only BRIBE_SAVED_REP_MULTIPLIER of a gain (a late one's loss is not softened).
        // A mission tied to no faction (missionFaction null) moves no standing at all.
        const signedReputation = bribe > 0 && claim.reputationChange > 0
          ? Math.round(claim.reputationChange * BRIBE_SAVED_REP_MULTIPLIER) : claim.reputationChange;
        // The Flying Colors bonus is for a clean run: a bribed one (design-factions 4.3) has no C_colors factor.
        const colored = bribe > 0 ? signedReputation : withColorsBonus(signedReputation, factionId, ship.factions.active_colors);
        const crewed = factionId ? withCrewReputationBonus(colored, ship.crew, factionId, { covert, traits: ship.traits }) : 0;
        // A pilot quirk raises only an overt mission's gain, a captain skill every mission's.
        const reputationChange = covert ? withSkillReputationBonus(crewed, ship.traits) : withQuirkReputationBonus(crewed, ship.traits);
        const reason = bribe > 0 ? LEDGER_REASONS.COMPLETE_BRIBED
          : withdrawnAfterWave > 0 ? LEDGER_REASONS.MISSION_WITHDRAWN
          : covert
            ? (claim.wasDetected ? LEDGER_REASONS.COMPLETE_COVERT_DETECTED : LEDGER_REASONS.COMPLETE_COVERT_CLEAN)
            : LEDGER_REASONS.MISSION_COMPLETED;
        const harmsRival = covert && claim.wasDetected && bribe === 0;
        const rivalHarm = harmsRival
          ? withCrewRivalHarmCut(claim.opposedReputationChange, ship.crew) : 0;
        await adjustMissionReputation(tx, playerId, factionId, reputationChange,
          harmsRival ? active.offer.opposed_faction_id : null,
          rivalHarm,
          { reason, missionId, bribePaidCredits: bribe });
        // The ledger always records a paid bribe to a sponsor, even when no standing moved (a capped or zero gain).
        if (factionId && bribe > 0 && !(await tx.reputationLedger.findFirst({ where: { playerId, missionId, reason } }))) {
          await tx.reputationLedger.create({ data: { playerId, missionId, reason, factionId, bribePaidCredits: bribe } });
        }
        // A survivor passage's origin is the wreck, no dock with a board to cool down.
        if (!isAcceptedInFlight(active.offer.type)) {
          const cooldownMs = Math.round(MISSION_COOLDOWN_MS * (1 - doctorCooldownReduction(ship.crew)) * quirkMult(ship.traits, 'cooldownMult'));
          await startCooldown(tx, playerId, stationId, Date.now(), cooldownMs);
        }
        const passengersAboard = unboarded(ship, active.offer.required_berths);
        await tx.spaceship.update({ where: { id: ship.id }, data: { passengersAboard } });
        const standings = await standingsOf(tx, playerId);
        const factions = await factionsClaim(tx, playerId);
        // Captain XP rides on the payout record above: a replayed claim never reaches this line.
        const researched = RESEARCH_TYPES.includes(active.offer.type) ? quirkMult(ship.traits, 'researchXpMult') : 1;
        const captain = await awardCaptainXp(tx, ship.captain, Math.round(missionXp(active.offer, claim) * researched), { missionCompleted: true, traits: ship.traits });
        // Morale and seniority follow the settlement; the token below carries the crew as it now stands.
        // The standing changes the pilot just made, for the crew's partisan morale (their loyalties to those
        // factions): the sponsor's gain or loss, and the rival's harm when the covert run was detected. A covert
        // run completed undetected moves the crew half as much.
        const factionDeltas = [
          ...(factionId ? [{ factionId, delta: reputationChange }] : []),
          ...(harmsRival ? [{ factionId: active.offer.opposed_faction_id, delta: -Math.abs(rivalHarm) }] : [])
        ];
        const settledCrew = await recordCrewSettlement(tx, ship, payroll, {
          settlement: missionSettlement(active.offer),
          payout, deferred, captainXp: captain.xpGained, factionDeltas, cleanCovert: covert && !claim.wasDetected
        });
        const currentShip = { ...ship, crew: settledCrew.crew };
        const dock = request.body.dockedReceipt ? await recordCrewDock(tx, currentShip, request.body.dockedReceipt, { payoutSettled: true }) : { ship: currentShip };
        const balance = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
        return {
          credits: balance.credits, payout, reputationChange, standings, factions, ship: dock.ship,
          passengersAboard, captain, clandestineBonusCredits: clandestineBonus, bribePaidCredits: bribe, bribeChargedCredits: bribeTaken, bribeShortfallCredits: bribeShortfall, crewMorale: settledCrew.effects, ...(dock.docking && { docking: dock.docking }), ...(lots && { lots })
        };
      }, SETTLEMENT_TRANSACTION);
    } catch (err) {
      if (err === OVERFLOW || err?.refusal) return err;
      if (err?.code === 'P2002') return null; // payout for this (player, mission) already recorded
      throw err;
    }
  }

  fastify.post('/missions/complete', { schema: completeSchema, config: { docked: 'gated' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const { claim, dockedReceipt } = request.body;
    // A docking the claim is relayed from is held to the guild shipyard's berth like any docked service, though not to a
    // station lockout: a locked-out pilot can still complete a mission. Without a receipt it is relayed from anywhere.
    if (dockedReceipt) {
      const refused = await dockedReceiptRefusal(dockedReceipt, { pilotId: request.user.sub, publicKey: fastify.claimKey.key, db: prisma, nowMs: Date.now(), log: request.log });
      if (refused) return reply.code(403).send(refused);
      const gated = await dockedGateRefusal(request, prisma, dockedReceipt, { lockout: false });
      if (gated) return reply.code(gated[0]).send(gated[1]);
    }

    // 1. The claim must be for the authenticated pilot's ship.
    if (request.user.sub !== claim.playerShipId) {
      return reply.code(403).send({ error: 'Claim does not belong to the authenticated pilot.' });
    }

    // 2. The pilot must hold this mission, or have had it closed as expired, accepted at the time the RTSE saw.
    let active = (await loadActive(request)).missions.find((mission) => mission.mission_id === claim.missionId);
    if (!active) {
      const closed = await reopenableMission(prisma, request.user.sub, claim.missionId);
      if (closed) active = toActiveMission(request.user.sub, fromStoredOffer(closed.offer), closed.acceptedAt);
    }
    if (!active) {
      if (await closedAsExpired(prisma, request.user.sub, claim.missionId)) return reply.code(400).send(EXPIRED_REFUSAL);
      return reply.code(404).send({ error: 'No matching active mission.' });
    }
    if (claim.acceptedAtMs !== active.accepted_at_ms
        || claim.destinationStationId !== active.offer.destination_station_id
        || claim.durationTakenMs !== claim.completedAtMs - claim.acceptedAtMs) {
      return reply.code(400).send({ error: 'Claim does not match the active mission.' });
    }

    // 3. Deadline. A late claim is paid what the engine decayed and signed, up to the hard cutoff.
    if (claim.completedAtMs < claim.acceptedAtMs) {
      return reply.code(400).send({ error: 'Claim completed outside the mission window.' });
    }
    if (claim.completedAtMs > lateCutoffMs(active.deadline_ms, active.offer.duration_limit_ms)) {
      return reply.code(400).send({ error: 'Mission has expired beyond the allowable late window.', code: 'mission_expired' });
    }

    if (claim.completedAtMs > Date.now() + MAX_FUTURE_SKEW_MS) {
      return reply.code(400).send({ error: 'Claim completion time is in the future.' });
    }
    const version = missionOfferVersion(active.offer);
    const covert = isCovert(active.offer);
    // The engine's final signed reward already includes the clean bonus, added AFTER speed/late
    // terms. Do not add it again at settlement or let a detected/overt claim use this allowance.
    // A bribed run earns none: the engine signs no clandestine bonus for it.
    const bribed = claim.bribePaidCredits > 0;
    const cleanBonus = covert && !claim.wasDetected && !bribed ? (active.offer.clandestine_bonus_credits ?? 0) : 0;
    if (claim.rewardCredits > maxRewardCredits(active.offer) + cleanBonus) {
      return reply.code(400).send({ error: 'Claim reward exceeds the most this mission can pay.' });
    }
    if (claim.withdrawnAfterWave > 0 && !isAssault(active.offer.type)) {
      return reply.code(400).send({ error: 'Only an assault mission can be withdrawn from.' });
    }
    // Lateness only lowers reputation, so a claim never gains more than the offer.
    if (claim.reputationChange > Math.max(0, active.offer.reputation_change)) {
      return reply.code(400).send({ error: 'Claim reputation exceeds the offered reputation.' });
    }

    // Detection attribution and opposed harm must match the signed offer; overt/V1 missions carry zero
    // attribution fields, including when defaults omit them. Only a mission with something to hide is
    // inspected, so only one can have paid a bribe; the engine signs no opposed harm for a bribed run.
    if (bribed && !(covert && active.offer.carries_contraband_or_operative)) {
      return reply.code(400).send({ error: 'Claim attribution does not match the active mission.' });
    }
    const expectedHarm = covert && claim.wasDetected && !bribed ? (active.offer.opposed_reputation_change ?? 0) : 0;
    if (claim.opposedReputationChange !== expectedHarm
        || (!covert && (claim.wasDetected || claim.exposureScoreMilli !== 0))) {
      return reply.code(400).send({ error: 'Claim attribution does not match the active mission.' });
    }

    // The cargo suffix is required exactly when the stored offer's signed type is GATHER.
    const gather = isGather(active.offer);
    if (gather ? CARGO_SUFFIX.slice(0, 3).some((field) => claim[field] === undefined) : CARGO_SUFFIX.some((field) => claim[field] !== undefined)) {
      return reply.code(400).send({
        error: gather ? 'A gather claim must carry the cargo record.' : 'Only a gather claim carries a cargo record.'
      });
    }

    // 4. Canonical Ed25519 signature by the engine's claim key.
    if (!verifyClaimSignature(claim, fastify.claimKey.key, gather, version)) {
      return reply.code(403).send({ error: 'Invalid claim signature.' });
    }

    // 5. Atomic settlement: payout (less the crew's share), reputation (with any Flying Colors bonus), cooldown, captain XP, and the passengers disembark.
    const settled = await settle(request, active, claim, request.body.deferCrewPay);
    if (settled === OVERFLOW) return conflict(reply, 'Payout would overflow the credit balance.');
    if (settled === null) return conflict(reply, 'Mission has already been completed.');
    if (settled.refusal) return reply.code(409).send(settled.refusal);
    return {
      success: true,
      credits: settled.credits,
      // `payout` is the signed reward and any Smuggler bonus; the crew's share comes out of it before the
      // pilot is credited.
      payout: settled.payout.grossCredits,
      ...settled.payout,
      ...(settled.clandestineBonusCredits > 0 && { clandestineBonusCredits: settled.clandestineBonusCredits }),
      // `bribe_paid_credits` is what the claim signs; `bribe_charged_credits` what this settlement took of it.
      ...(settled.bribePaidCredits > 0 && { bribe_paid_credits: settled.bribePaidCredits, bribe_charged_credits: settled.bribeChargedCredits }),
      // Taken from this mission's pay for the bribes the engine delivered that the balance could not cover then.
      ...(settled.bribeShortfallCredits > 0 && { bribe_shortfall_credits: settled.bribeShortfallCredits }),
      reputation_change: settled.reputationChange,
      standings: settled.standings,
      ...settled.captain,
      ...(settled.crewMorale.length > 0 && { crew_morale: settled.crewMorale }),
      ...(settled.docking?.applied && { docking: settled.docking }),
      ...(settled.docking?.departed?.length && { departed_crew: settled.docking.departed }),
      ...(settled.lots && { lots: settled.lots }),
      token: await tokenFor(request, settled.ship, settled.passengersAboard, settled.factions)
    };
  });

  // The engine's `CustomsSeizureClaim`: customs captured the pilot's ship (tier 1 to 4), relayed by the client
  // once the frame that ended the docking is over. Verified by signature alone, applied once per nonce
  // (applyCustomsSeizure) and answered with the same body again if replayed. The station lockout a capture
  // earns is enforced here (docking services, mission board) and, through the enforcement projection, by
  // the engine (hailing, auto-clearance, docking).
  fastify.post('/missions/seizure', { schema: seizureSchema, config: { docked: 'none' }, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const { claim } = request.body;
    if (request.user.sub !== claim.pilotId) {
      return reply.code(403).send({ error: 'Claim does not belong to the authenticated pilot.' });
    }
    const nowMs = Date.now();
    if (claim.seizedAtMs > nowMs + MAX_SEIZURE_FUTURE_SKEW_MS) {
      return reply.code(400).send({ error: 'Claim seizure time is in the future.' });
    }
    if (!verifyCustomsSeizure(claim, fastify.claimKey.key)) {
      return reply.code(403).send({ error: 'Invalid claim signature.' });
    }

    const outcome = await settleCustomsSeizure({ prisma, fastify, playerId: request.user.sub, claim, nowMs });
    if (outcome.failure) return reply.code(outcome.failure.status).send(outcome.failure.body);
    return {
      ...outcome.body,
      replayed: Boolean(outcome.replayed),
      token: await tokenFor(request, outcome.ship, outcome.passengersAboard, outcome.ship.factions)
    };
  });
}
