import { UUID_PATTERN } from '../../config/patterns.js';
import { SessionAdmission, ShipStateReportAck, ShipStateReportStatus } from '../../lib/contracts/ship-state.js';
import { buildEnforcementProjection } from '../../lib/enforcement-projection.js';
import { enginesOfflineWindow } from '../../lib/combat-orders.js';
import { applyShipStateReport, decodeShipStateReport, jumpReturnsOf } from '../../lib/ship-state.js';
import env from '../../config/env.js';

const PROTOBUF_CONTENT_TYPE = 'application/x-protobuf';
const RETRY_AFTER_MS = '1000';

const STATUS = Object.freeze({
  applied: ShipStateReportStatus.SHIP_STATE_REPORT_STATUS_APPLIED,
  superseded: ShipStateReportStatus.SHIP_STATE_REPORT_STATUS_SUPERSEDED,
  retry: ShipStateReportStatus.SHIP_STATE_REPORT_STATUS_RETRYABLE,
  rejected: ShipStateReportStatus.SHIP_STATE_REPORT_STATUS_REJECTED
});

function sendAck(reply, report, outcome) {
  const ack = ShipStateReportAck.create({
    pilotId: report?.pilotId ?? '',
    stateOrder: report?.state?.stateOrder ?? '0',
    status: STATUS[outcome],
    retryAfterMs: outcome === 'retry' ? RETRY_AFTER_MS : '0'
  });
  return reply.type(PROTOBUF_CONTENT_TYPE).send(Buffer.from(ShipStateReportAck.encode(ack).finish()));
}

// The engine's side of "Ship state and session resume". No client reaches these, and a report changes no authority
// revision and makes no token stale.
export default async function rtseShipStateRoutes(fastify) {
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticateRtseWorkload);

  fastify.post('/ship-state', async (request, reply) => {
    const decoded = decodeShipStateReport(request.body);
    if (!decoded) return sendAck(reply, null, 'rejected');
    const { report } = decoded;
    try {
      const outcome = await applyShipStateReport(prisma, report, { claimKey: fastify.claimKey?.key });
      if (outcome === 'rejected') request.log.warn({ pilotId: report.pilotId }, 'Ship state report rejected.');
      if (outcome === 'applied' && !jumpReturnsOf(report.state.jumpReturnsAtMs)) {
        request.log.warn({ pilotId: report.pilotId }, 'Ship state report jump list ignored.');
      }
      return sendAck(reply, report, outcome);
    } catch (err) {
      request.log.error(err, 'Ship state report failed before commit.');
      return sendAck(reply, report, 'retry');
    }
  });

  // What the engine needs to admit a session: the enforcement projection, as .../authority answers it, and the
  // stored ship state, signed. A pilot with no stored state gets neither resume field. With COMBAT_ENABLED the resume
  // state also carries a disabled ship's restore countdown (engines_offline_started_at_ms and _until_ms, as combat
  // settlement stored them), so a reconnect or an engine restart resumes it exactly; it needs a stored state to ride on,
  // which a ship that fought in free flight has.
  fastify.get('/players/:pilotId/admission', {
    schema: { params: { type: 'object', required: ['pilotId'], properties: { pilotId: { type: 'string', minLength: 1, maxLength: 256 } } } }
  }, async (request, reply) => {
    const { pilotId } = request.params;
    const projection = UUID_PATTERN.test(pilotId) ? await buildEnforcementProjection(prisma, pilotId) : null;
    if (!projection) return reply.code(404).send({ error: 'PILOT_NOT_FOUND' });
    const row = await prisma.pilotShipState.findUnique({ where: { playerId: pilotId } });
    const ship = row && env.COMBAT_ENABLED
      ? await prisma.spaceship.findFirst({
        where: { playerId: pilotId, active: true },
        orderBy: { createdAt: 'asc' },
        select: { enginesOfflineStartedAt: true, enginesOfflineUntil: true }
      })
      : null;
    const ids = { pilotId, issuerKeyId: env.ENFORCEMENT_ISSUER_KEY_ID };
    const resume = row ? fastify.signShipResume(row, ids, enginesOfflineWindow(ship)) : {};
    const admission = SessionAdmission.create({ projection: fastify.signEnforcementProjection(projection), ...resume });
    return reply.type(PROTOBUF_CONTENT_TYPE).send(Buffer.from(SessionAdmission.encode(admission).finish()));
  });
}
