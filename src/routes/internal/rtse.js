import { createHash } from 'node:crypto';
import { MAX_SEIZURE_FUTURE_SKEW_MS } from '../../config/customs.js';
import { UUID_PATTERN } from '../../config/patterns.js';
import { MINING_VIOLATION_MAX_FUTURE_SKEW_MS, PATROL_FINE_MAX_FUTURE_SKEW_MS } from '../../config/regulation.js';
import { verifyCustomsSeizure } from '../../lib/customs-seizure.js';
import {
  EnforcementProjection,
  PenaltyAckStatus,
  PenaltyDelivery,
  PenaltyDeliveryAck,
  PenaltyKind,
  PenaltyRejectionReason
} from '../../lib/contracts/penalty.js';
import env from '../../config/env.js';
import {
  claimFromProto,
  combatClaimProblem,
  combatDeliveryId,
  settleCombatOutcome,
  verifyCombatOutcomeClaim
} from '../../lib/combat-settlement.js';
import {
  cargoLossClaimProblem,
  cargoLossDeliveryId,
  claimFromProto as cargoLossFromProto,
  settleCargoLoss,
  verifyCargoLossClaim
} from '../../lib/cargo-loss.js';
import {
  claimFromProto as customsBribeFromProto,
  customsBribeClaimProblem,
  customsBribeDeliveryId,
  settleCustomsBribe,
  verifyCustomsBribeClaim
} from '../../lib/customs-bribe.js';
import { buildEnforcementProjection } from '../../lib/enforcement-projection.js';
import {
  claimFromProto as harvesterWearFromProto,
  harvesterWearClaimProblem,
  harvesterWearDeliveryId,
  settleHarvesterWear,
  verifyHarvesterWearClaim
} from '../../lib/harvester-wear.js';
import {
  claimFromProto as patrolFineFromProto,
  patrolFineClaimProblem,
  patrolFineDeliveryId,
  settlePatrolFine,
  verifyPatrolFineClaim
} from '../../lib/patrol-fine.js';
import { verifyMiningViolation } from '../../lib/mining-violation.js';
import { settleCustomsSeizure, settleMiningViolation } from '../../lib/penalty-settlement.js';

const PROTOBUF_CONTENT_TYPE = 'application/x-protobuf';
const asSafeUnixMs = (value) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
};

const uuidFromBytes = (value) => {
  if (!Buffer.isBuffer(value) || value.length !== 16) return null;
  const hex = value.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

// Hash the wire bytes received from the workload, rather than a decoded/re-encoded equivalent. That
// binds an ACK to this exact envelope even if a future producer adds an unknown protobuf field.
const deliveryHash = (wireBytes) => createHash('sha256').update(wireBytes).digest();

function reject(delivery, proofHash, rejectionReason) {
  return {
    deliveryId: delivery?.deliveryId ?? '',
    proofHash,
    status: PenaltyAckStatus.PENALTY_ACK_STATUS_REJECTED,
    authorityRevision: '0',
    rejectionReason,
    retryAfterMs: '0'
  };
}

function retry(delivery, proofHash, retryAfterMs = 1_000) {
  return {
    deliveryId: delivery?.deliveryId ?? '',
    proofHash,
    status: PenaltyAckStatus.PENALTY_ACK_STATUS_RETRYABLE,
    authorityRevision: '0',
    rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_UNSPECIFIED,
    retryAfterMs: String(retryAfterMs)
  };
}

function sendAck(reply, ack) {
  return reply.type(PROTOBUF_CONTENT_TYPE).send(Buffer.from(PenaltyDeliveryAck.encode(PenaltyDeliveryAck.fromPartial(ack)).finish()));
}

function deliveryId(kind, pilotId, nonce) {
  const name = kind === PenaltyKind.PENALTY_KIND_CUSTOMS_SEIZURE ? 'CUSTOMS_SEIZURE' : 'MINING_VIOLATION';
  return `${name}:${pilotId}:${nonce.toString('hex')}`;
}

// The kinds this service settles. A combat outcome only with COMBAT_ENABLED: until then it is refused as unsupported,
// exactly as a meta-service older than eotha-contracts 1.33.0 refuses it. A cargo loss (1.39.0) always: pirates take
// cargo without combat. A patrol fine (1.43.0) always: a patrol boards a ship when the engine runs no combat.
// Harvester wear (1.56.0) always. A customs bribe (1.57.0) always: the engine sends one only once this service settles it.
const supportedKinds = () => [
  PenaltyKind.PENALTY_KIND_CUSTOMS_SEIZURE,
  PenaltyKind.PENALTY_KIND_MINING_VIOLATION,
  PenaltyKind.PENALTY_KIND_CARGO_LOSS,
  PenaltyKind.PENALTY_KIND_PATROL_FINE,
  PenaltyKind.PENALTY_KIND_HARVESTER_WEAR,
  PenaltyKind.PENALTY_KIND_CUSTOMS_BRIBE,
  ...(env.COMBAT_ENABLED ? [PenaltyKind.PENALTY_KIND_COMBAT_OUTCOME] : [])
];

// A combat outcome delivery (PENALTY_KIND_COMBAT_OUTCOME): the engine-signed CombatOutcomeClaim, checked exactly as
// the client's relay checks it (src/lib/combat-settlement.js).
function validateCombatDelivery(delivery, claimKey, nowMs) {
  const claim = claimFromProto(delivery.combatOutcome);
  if (!claim || !UUID_PATTERN.test(claim.pilotId) || claim.nonce.length !== 16) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  }
  if (delivery.deliveryId !== combatDeliveryId(claim)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_DELIVERY_ID_MISMATCH };
  }
  if (combatClaimProblem(claim, nowMs) || !verifyCombatOutcomeClaim(claim, claimKey)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  }
  return { kind: 'combat', playerId: claim.pilotId, claim };
}

// A cargo loss delivery (PENALTY_KIND_CARGO_LOSS): the engine-signed CargoLossClaim (src/lib/cargo-loss.js). The engine
// is its only sender.
function validateCargoLossDelivery(delivery, claimKey) {
  const claim = cargoLossFromProto(delivery.cargoLoss);
  if (!claim || !UUID_PATTERN.test(claim.pilotId) || claim.nonce.length !== 16) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  }
  if (delivery.deliveryId !== cargoLossDeliveryId(claim)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_DELIVERY_ID_MISMATCH };
  }
  if (cargoLossClaimProblem(claim) || !verifyCargoLossClaim(claim, claimKey)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  }
  return { kind: 'cargoLoss', playerId: claim.pilotId, claim };
}

// A patrol fine delivery (PENALTY_KIND_PATROL_FINE): the engine-signed PatrolFineClaim (src/lib/patrol-fine.js). The
// engine is its only sender. One from further ahead of our clock than PATROL_FINE_MAX_FUTURE_SKEW_MS is refused.
function validatePatrolFineDelivery(delivery, claimKey, nowMs) {
  const claim = patrolFineFromProto(delivery.patrolFine);
  if (!claim || !UUID_PATTERN.test(claim.pilotId) || claim.nonce.length !== 16) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  }
  if (delivery.deliveryId !== patrolFineDeliveryId(claim)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_DELIVERY_ID_MISMATCH };
  }
  if (patrolFineClaimProblem(claim) || claim.issuedAtMs > nowMs + PATROL_FINE_MAX_FUTURE_SKEW_MS
      || !verifyPatrolFineClaim(claim, claimKey)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  }
  return { kind: 'patrolFine', playerId: claim.pilotId, claim };
}

// A harvester wear delivery (PENALTY_KIND_HARVESTER_WEAR): the engine-signed HarvesterWearClaim
// (src/lib/harvester-wear.js). The engine is its only sender.
function validateHarvesterWearDelivery(delivery, claimKey) {
  const claim = harvesterWearFromProto(delivery.harvesterWear);
  if (!claim || !UUID_PATTERN.test(claim.pilotId) || claim.nonce.length !== 16) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  }
  if (delivery.deliveryId !== harvesterWearDeliveryId(claim)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_DELIVERY_ID_MISMATCH };
  }
  if (harvesterWearClaimProblem(claim) || !verifyHarvesterWearClaim(claim, claimKey)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  }
  return { kind: 'harvesterWear', playerId: claim.pilotId, claim };
}

// A customs bribe delivery (PENALTY_KIND_CUSTOMS_BRIBE): the engine-signed CustomsBribeClaim
// (src/lib/customs-bribe.js). The engine is its only sender, and the claim never expires on a clock.
function validateCustomsBribeDelivery(delivery, claimKey) {
  const claim = customsBribeFromProto(delivery.customsBribe);
  if (!claim || !UUID_PATTERN.test(claim.pilotId) || claim.nonce.length !== 16) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  }
  if (delivery.deliveryId !== customsBribeDeliveryId(claim)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_DELIVERY_ID_MISMATCH };
  }
  if (customsBribeClaimProblem(claim) || !verifyCustomsBribeClaim(claim, claimKey)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  }
  return { kind: 'customsBribe', playerId: claim.pilotId, claim };
}

function validateDelivery(delivery, claimKey, nowMs) {
  const proofCount = Number(Boolean(delivery.customsSeizure)) + Number(Boolean(delivery.miningViolation))
    + Number(Boolean(delivery.combatOutcome)) + Number(Boolean(delivery.cargoLoss)) + Number(Boolean(delivery.patrolFine))
    + Number(Boolean(delivery.harvesterWear)) + Number(Boolean(delivery.customsBribe));
  if (proofCount !== 1) return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_MALFORMED_ENVELOPE };
  const customs = delivery.customsSeizure;
  const mining = delivery.miningViolation;
  if (!supportedKinds().includes(delivery.kind)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_UNSUPPORTED_KIND };
  }
  if ((delivery.kind === PenaltyKind.PENALTY_KIND_CUSTOMS_SEIZURE && !customs)
      || (delivery.kind === PenaltyKind.PENALTY_KIND_MINING_VIOLATION && !mining)
      || (delivery.kind === PenaltyKind.PENALTY_KIND_COMBAT_OUTCOME && !delivery.combatOutcome)
      || (delivery.kind === PenaltyKind.PENALTY_KIND_CARGO_LOSS && !delivery.cargoLoss)
      || (delivery.kind === PenaltyKind.PENALTY_KIND_PATROL_FINE && !delivery.patrolFine)
      || (delivery.kind === PenaltyKind.PENALTY_KIND_HARVESTER_WEAR && !delivery.harvesterWear)
      || (delivery.kind === PenaltyKind.PENALTY_KIND_CUSTOMS_BRIBE && !delivery.customsBribe)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_KIND_PROOF_MISMATCH };
  }
  if (delivery.combatOutcome) return validateCombatDelivery(delivery, claimKey, nowMs);
  if (delivery.cargoLoss) return validateCargoLossDelivery(delivery, claimKey);
  if (delivery.patrolFine) return validatePatrolFineDelivery(delivery, claimKey, nowMs);
  if (delivery.harvesterWear) return validateHarvesterWearDelivery(delivery, claimKey);
  if (delivery.customsBribe) return validateCustomsBribeDelivery(delivery, claimKey);

  const proof = customs ?? mining;
  const nonce = Buffer.from(proof.nonce);
  if (!proof.pilotId || !UUID_PATTERN.test(proof.pilotId) || nonce.length !== 16) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  }
  if (delivery.deliveryId !== deliveryId(delivery.kind, proof.pilotId, nonce)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_DELIVERY_ID_MISMATCH };
  }

  if (customs) {
    const seizedAtMs = asSafeUnixMs(customs.seizedAtMs);
    const stationEntityId = uuidFromBytes(customs.stationEntityId);
    if (seizedAtMs === null || !stationEntityId) {
      return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
    }
    const claim = {
      pilotId: customs.pilotId,
      stationEntityId,
      systemH3: customs.systemH3,
      controllingFactionId: customs.controllingFactionId,
      missionId: customs.missionId,
      inspectionOutcome: customs.inspectionOutcome,
      captureTier: customs.captureTier,
      exposureScoreMilli: customs.exposureScoreMilli,
      seizedAtMs,
      nonce: nonce.toString('base64'),
      signature: Buffer.from(customs.signature).toString('base64')
    };
    if (seizedAtMs > nowMs + MAX_SEIZURE_FUTURE_SKEW_MS || !verifyCustomsSeizure(claim, claimKey)) {
      return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
    }
    return { kind: 'customs', playerId: claim.pilotId, claim };
  }

  const issuedAtMs = asSafeUnixMs(mining.issuedAtMs);
  if (issuedAtMs === null) return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  const notice = {
    pilotId: mining.pilotId,
    systemH3: mining.systemH3,
    controllingFactionId: mining.controllingFactionId,
    issuedAtMs,
    nonce: nonce.toString('base64'),
    signature: Buffer.from(mining.signature).toString('base64')
  };
  if (issuedAtMs > nowMs + MINING_VIOLATION_MAX_FUTURE_SKEW_MS || !verifyMiningViolation(notice, claimKey)) {
    return { rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_INVALID_SOURCE_PROOF };
  }
  return { kind: 'mining', playerId: notice.pilotId, notice };
}

export default async function rtseInternalRoutes(fastify) {
  // Workload identity deliberately runs before protobuf decoding or source-proof verification.
  fastify.addHook('onRequest', fastify.authenticateRtseWorkload);

  fastify.post('/penalty-events', async (request, reply) => {
    if (!Buffer.isBuffer(request.body)) {
      return sendAck(reply, reject(null, Buffer.alloc(0), PenaltyRejectionReason.PENALTY_REJECTION_REASON_MALFORMED_ENVELOPE));
    }
    let delivery;
    try {
      delivery = PenaltyDelivery.decode(request.body);
    } catch {
      return sendAck(reply, reject(null, createHash('sha256').update(request.body).digest(), PenaltyRejectionReason.PENALTY_REJECTION_REASON_MALFORMED_ENVELOPE));
    }
    const proofHash = deliveryHash(request.body);
    if (!fastify.claimKey) return sendAck(reply, retry(delivery, proofHash));

    const checked = validateDelivery(delivery, fastify.claimKey.key, Date.now());
    if (checked.rejectionReason) return sendAck(reply, reject(delivery, proofHash, checked.rejectionReason));

    try {
      const settle = {
        customs: () => settleCustomsSeizure({ prisma: fastify.prisma, fastify, playerId: checked.playerId, claim: checked.claim }),
        mining: () => settleMiningViolation({ prisma: fastify.prisma, fastify, playerId: checked.playerId, notice: checked.notice }),
        combat: () => settleCombatOutcome({ prisma: fastify.prisma, fastify, playerId: checked.playerId, claim: checked.claim }),
        cargoLoss: () => settleCargoLoss({ prisma: fastify.prisma, fastify, playerId: checked.playerId, claim: checked.claim }),
        patrolFine: () => settlePatrolFine({ prisma: fastify.prisma, fastify, playerId: checked.playerId, claim: checked.claim }),
        harvesterWear: () => settleHarvesterWear({ prisma: fastify.prisma, fastify, playerId: checked.playerId, claim: checked.claim }),
        customsBribe: () => settleCustomsBribe({ prisma: fastify.prisma, fastify, playerId: checked.playerId, claim: checked.claim })
      }[checked.kind];
      const outcome = await settle();
      if (outcome.failure) {
        // A pilot who does not exist never will: ids are made here, and a reset one is not reused. So it is final too.
        return sendAck(reply, reject(delivery, proofHash, PenaltyRejectionReason.PENALTY_REJECTION_REASON_KIND_PROOF_MISMATCH));
      }
      return sendAck(reply, {
        deliveryId: delivery.deliveryId,
        proofHash,
        status: outcome.replayed ? PenaltyAckStatus.PENALTY_ACK_STATUS_DUPLICATE : PenaltyAckStatus.PENALTY_ACK_STATUS_APPLIED,
        authorityRevision: outcome.authorityRevision.toString(),
        projection: outcome.projection,
        rejectionReason: PenaltyRejectionReason.PENALTY_REJECTION_REASON_UNSPECIFIED,
        retryAfterMs: '0',
        // A combat defeat: 0 when towed (the fee was taken), else the end of the in-place restore, as first committed.
        enginesOfflineUntilMs: outcome.ledger?.enginesOfflineUntilMs?.toString() ?? '0'
      });
    } catch (err) {
      request.log.error(err, 'Penalty delivery settlement failed before commit.');
      return sendAck(reply, retry(delivery, proofHash));
    }
  });

  fastify.get('/players/:pilotId/authority', {
    schema: { params: { type: 'object', required: ['pilotId'], properties: { pilotId: { type: 'string', minLength: 1, maxLength: 256 } } } }
  }, async (request, reply) => {
    if (!UUID_PATTERN.test(request.params.pilotId)) return reply.code(404).send({ error: 'PILOT_NOT_FOUND' });
    const projection = await buildEnforcementProjection(fastify.prisma, request.params.pilotId);
    if (!projection) return reply.code(404).send({ error: 'PILOT_NOT_FOUND' });
    const signedProjection = fastify.signEnforcementProjection(projection);
    return reply.type(PROTOBUF_CONTENT_TYPE).send(Buffer.from(
      // The endpoint returns the exact contract message rather than a JSON projection lookalike.
      EnforcementProjection.encode(signedProjection).finish()
    ));
  });
}
