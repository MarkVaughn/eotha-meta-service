// The generated implementation is vendored from the merged eotha-contracts penalty-delivery
// package. Keep application code dependent on this small adapter rather than on generated paths.
export {
  EnforcementProjection,
  PenaltyAckStatus,
  PenaltyDelivery,
  PenaltyDeliveryAck,
  PenaltyKind,
  PenaltyRejectionReason
} from './penalty/eotha/internal/v1/penalty_delivery.js';
// The cause a CargoLossClaim (PenaltyDelivery.cargo_loss, 1.39.0) names, and the reason a PatrolFineClaim
// (PenaltyDelivery.patrol_fine, 1.43.0) gives.
export { CargoLossCause, PatrolFineReason } from './penalty/eotha/rtse/v1/simulation.js';
