import { randomUUID } from 'node:crypto';
import { CARGO_MAX_LOTS } from '../../config/cargo.js';
import {
  SETTLEMENT, addSeniorityXp, moraleAfterChange, moraleBand, seniorityXpGain, shoreContactsNote, withoutShoreContacts
} from '../../config/crew-morale.js';
import {
  CREW_MANIFEST_CLOCK_SKEW_MS,
  EXPEDITION_MAX_CREW,
  EXPEDITION_MAX_FUTURE_SKEW_MS,
  EXPEDITION_MAX_ID_LENGTH,
  EXPEDITION_MAX_LABEL_LENGTH,
  EXPEDITION_TRAUMA_DURATION_MS
} from '../../config/expedition.js';
import { DETENTION_MS } from '../../config/customs.js';
import { MAX_REWARD_CREDITS } from '../../config/missions.js';
import { SHELLWORLD_SHELLS } from '../../config/shellworld.js';
import { H3_PATTERN } from '../../config/patterns.js';
import { awardCaptainXp } from '../../lib/captain.js';
import { currentLease, toStoredLots, cargoLotSchema } from '../../lib/cargo.js';
import { activeCrewOf, deductCrewRevenueShare } from '../../lib/crew.js';
import { buildCrewManifest, signCrewManifest } from '../../lib/crew-manifest.js';
import { awayTeamClaimIsAuthentic, awayTeamClaimNonceKey, awayTeamClaimProblem, normalizeAwayTeamClaim } from '../../lib/expedition.js';
import { lastExpeditionResult, recordExpeditionRefusal } from '../../lib/expedition-results.js';
import {
  LEDGER_REASONS, adjustMissionReputation, factionsClaim, missionFaction, standingsOf, withSkillReputationBonus
} from '../../lib/reputation.js';
import { isCovert } from '../../lib/mission-offer.js';
import { lockActiveShip, reissueToken, toLoadout } from '../../lib/ship.js';
import { runOfResult, runPermit, settleRun, settlementOfClaim } from '../../lib/shellworld.js';
import { SETTLEMENT_TRANSACTION } from '../../config/database.js';
import { recordOnboardingExpedition } from '../../lib/onboarding.js';
import { CREDIT_REASONS, changeCredits } from '../../lib/credits.js';
import { expiresAtMs } from '../../config/missions.js';
import { closeExpiredMissions, reopenableMission } from '../../lib/mission-abandon.js';
import { addSharedSchemas } from '../../schemas/index.js';
import { crewManifestResponses, settleResponses } from '../../schemas/expeditions.js';
import { SECURITY } from '../../schemas/shared.js';

const uint32 = { type: 'integer', minimum: 0, maximum: 4_294_967_295 };
const int32 = { type: 'integer', minimum: -2_147_483_648, maximum: 2_147_483_647 };
const NONCE_B64_PATTERN = '^[A-Za-z0-9+/]{22}==$';
const SIGNATURE_B64_PATTERN = '^[A-Za-z0-9+/]{86}==$';

// The `claim` of a request body: an `AwayTeamClaim` (eotha-contracts `rtse/v1/expedition.proto`) as camelCase
// proto-JSON, which omits a field holding its zero value. This schema only decides how a claim the engine did not sign
// for this pilot is refused (400 for a body that is not the shape of a claim, 403 otherwise): the route attaches its
// verdict instead of stopping on it, because an authentic claim is judged on its signed fields alone
// (`normalizeAwayTeamClaim`, `awayTeamClaimProblem`). A crew state's `classId` and `rankId` are display only: allowed,
// never read.
const awayTeamClaimSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['pilotId', 'systemH3', 'planetId', 'siteNodeH3', 'outcomeTier', 'completedAtMs', 'nonce', 'signature'],
  properties: {
    pilotId: { type: 'string', minLength: 1, maxLength: EXPEDITION_MAX_ID_LENGTH },
    systemH3: { type: 'string', pattern: H3_PATTERN },
    planetId: { type: 'string', minLength: 1, maxLength: EXPEDITION_MAX_ID_LENGTH },
    siteNodeH3: { type: 'string', pattern: H3_PATTERN },
    missionId: { type: 'string', maxLength: EXPEDITION_MAX_ID_LENGTH, default: '' },
    outcomeTier: { type: 'integer', minimum: 1, maximum: 5 },
    rewardCredits: { ...uint32, default: 0 },
    captainXp: { ...uint32, default: 0 },
    sponsorReputationDelta: { ...int32, default: 0 },
    rivalReputationDelta: { ...int32, default: 0 },
    crewStates: {
      type: 'array',
      minItems: 1,
      maxItems: EXPEDITION_MAX_CREW,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['crewId'],
        properties: {
          crewId: { type: 'string', minLength: 1, maxLength: EXPEDITION_MAX_ID_LENGTH },
          classId: { type: 'string', maxLength: EXPEDITION_MAX_LABEL_LENGTH },
          rankId: { type: 'string', maxLength: EXPEDITION_MAX_LABEL_LENGTH },
          moraleDelta: { ...int32, default: 0 },
          seniorityXpEarned: { ...uint32, default: 0 },
          sufferedTrauma: { type: 'boolean', default: false },
          traumaType: { type: 'string', maxLength: EXPEDITION_MAX_LABEL_LENGTH, default: '' }
        }
      }
    },
    recoveredLots: { type: 'array', maxItems: CARGO_MAX_LOTS, items: cargoLotSchema, default: [] },
    completedAtMs: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    nonce: { type: 'string', pattern: NONCE_B64_PATTERN },
    signature: { type: 'string', pattern: SIGNATURE_B64_PATTERN },
    // The result of a shellworld run, on that run's claim only. No default: its presence decides the signed layout.
    shellworld: {
      type: 'object',
      additionalProperties: false,
      required: ['regionH3', 'week', 'runId', 'end'],
      properties: {
        regionH3: { type: 'string', pattern: H3_PATTERN },
        week: uint32,
        runId: { type: 'string', pattern: NONCE_B64_PATTERN },
        shellsCleared: { type: 'integer', minimum: 0, maximum: SHELLWORLD_SHELLS },
        end: uint32,
        coreDrawWon: { type: 'boolean' }
      }
    }
  }
};

const settleSchema = {
  tags: ['expeditions'],
  summary: 'Settle an expedition',
  description: 'Settles an away team claim the engine signed, once; the claim of a shellworld run once per run too, and never once per site. Its answer adds `shellworld`. A repeat is refused with the first settlement (409 away_team_claim_replayed). A claim naming a member customs are holding is refused whole (409 away_team_crew_detained, with crew_ids) and can be relayed after the hold ends, unless its completedAtMs is at or before the seizure.',
  security: SECURITY,
  response: settleResponses,
  body: { type: 'object', required: ['claim'], additionalProperties: false, properties: { claim: awayTeamClaimSchema } }
};

const OVERFLOW = Symbol('credit-overflow');

// The `problem` of a claim for a site the pilot has a settled expedition at.
const SITE_ALREADY_LANDED = 'siteNodeH3 names a site this pilot has already landed';

// The sponsor and rival of an expedition: those of the mission it was flown for, as the pilot still holds it, or as it
// was closed as expired after the expedition finished. A free-roam discovery (no mission), or a mission already
// completed or abandoned, names no faction: the claim carries
// reputation deltas but not whose, so there is nothing to apply them to. Null then. A mission tied to no faction has a
// null sponsor (missionFaction), whose delta moves no standing; with no rival either, it names no faction: null.
async function expeditionFactions(tx, playerId, missionId, completedAtMs) {
  if (!missionId) return null;
  let mission = await tx.playerMission.findUnique({ where: { playerId_missionId: { playerId, missionId } } });
  if (!mission) {
    const closed = await reopenableMission(tx, playerId, missionId);
    if (closed && completedAtMs <= expiresAtMs(closed.acceptedAt.getTime(), closed.offer.duration_limit_ms)) mission = closed;
  }
  if (!mission) return null;
  const sponsorId = missionFaction(mission.offer);
  const rivalId = mission.offer.opposed_faction_id || null;
  return sponsorId || rivalId ? { sponsorId, rivalId, covert: isCovert(mission.offer) } : null;
}

// What a claim that is recorded as refused for good is answered with, the first time and on every repeat.
const refusalOf = (refusal, replayed) => ({
  error: 'The away team claim is authentic but can never be settled. It is recorded as an expedition result and applies nothing.',
  code: 'away_team_claim_unsettleable',
  problem: refusal.problem,
  recorded: true,
  recorded_at: refusal.createdAt.toISOString(),
  replayed
});

// What a replayed claim is answered with: the first settlement, as its record kept it.
const settlementOf = (record) => ({
  expedition_id: record.id,
  outcome_tier: record.outcomeTier,
  gross_credits: record.grossCredits,
  crew_share_credits: record.crewWageShareCredits,
  net_credits: record.netCredits,
  captain_xp: record.captainXp,
  settled_at: record.createdAt.toISOString()
});

// What a claim settled before is answered with; `shellworld` is the settlement of a shellworld claim.
const replayOf = (record, shellworld) => ({
  error: 'This away team claim was already settled.',
  code: 'away_team_claim_replayed',
  ...settlementOf(record),
  ...(shellworld && { shellworld }),
  recorded: true,
  replayed: true
});

const crewManifestSchema = {
  tags: ['expeditions'],
  summary: 'Sign a crew manifest',
  description: 'Signs the crew manifest the client presents to the engine before an expedition. Each call signs a fresh one. With `shellworldRegionH3` the manifest carries the permit of the pilot\'s run of this week on that shellworld, and none is signed once that run is used.',
  security: SECURITY,
  response: crewManifestResponses,
  // A ShellworldManifestRequest, or no body for an ordinary landing.
  body: {
    type: ['object', 'null'],
    additionalProperties: false,
    properties: { shellworldRegionH3: { type: 'string', pattern: `^$|${H3_PATTERN}` } }
  }
};

/**
 * The two ends of an away-team expedition this service holds. Before the landing it signs the pilot's crew manifest,
 * which tells the engine who the crew are and which expedition result this service recorded last. After it, it settles
 * the engine's signed AwayTeamClaim: credits, experience, morale, trauma, cargo and standing in one transaction under
 * the pilot's lock, once per claim nonce and once per site for each pilot. A replay changes nothing and is refused with
 * the first result.
 *
 * A shellworld run (eotha-contracts 1.88.0) is the same expedition: its manifest carries the week's run permit, and its
 * one claim is settled once per run rather than once per site, with the core's exotic blueprint in the same transaction
 * (src/lib/shellworld.js).
 *
 * Which claims count as a recorded result (eotha-contracts 1.22.0, `AwayCrewManifest.last_claim_nonce`):
 *   - Only an authentic claim is ever recorded or has its nonce consumed: one whose signature verifies under the claim
 *     key and whose pilot is the caller. A forged or foreign copy does neither.
 *   - A settled claim is recorded (`ExpeditionRecord`).
 *   - An authentic claim that can never be settled (a signed field out of bounds, or a site this pilot already has a
 *     settled expedition at) is recorded too, with nothing applied (`ExpeditionRefusal`), so a pilot is never stuck
 *     behind a result this service will not settle.
 *   - A refusal that is transient or that the client can induce (a claim dated ahead of this clock, crew not aboard,
 *     still traumatized or held by customs, a full hold, a balance at the cap) records nothing and consumes nothing:
 *     the claim's crew effects are never skipped that way, and the claim can be relayed again.
 *   - The exception is a member permanently removed from the pilot's roster (`DepartedCrew`): a claim naming one is
 *     settled and recorded for the members who remain, and what it holds for that member is discarded.
 */
export default async function expeditionRoutes(fastify) {
  addSharedSchemas(fastify);
  const prisma = fastify.prisma;
  fastify.addHook('onRequest', fastify.authenticate);

  // Signs the crew manifest the client presents to the engine with CLIENT_INTENT_INITIATE_EXPEDITION: the crew aboard
  // the pilot's active ship who are fit to land, as they stand now, the captain's level and the nonce of the last
  // expedition result recorded for the pilot. Each call signs a fresh one (a new nonce, five minutes to live), read
  // under the pilot's lock so it never shows half of a settlement.
  fastify.post('/expeditions/crew-manifest', { schema: crewManifestSchema, config: { docked: 'none' } }, async (request, reply) => {
    // The engine verifies a manifest against the meta-service keys it is provisioned with, the voucher key ring: one
    // key signs both records, each under its own domain.
    const key = fastify.intelVoucherKey;
    if (!key) {
      return reply.code(503).send({ error: 'This service cannot sign crew manifests.', code: 'crew_manifest_key_not_configured' });
    }
    const playerId = request.user.sub;
    const regionH3 = request.body?.shellworldRegionH3;
    const { ship, last, nowMs, permit } = await prisma.$transaction(async (tx) => {
      const locked = await lockActiveShip(tx, request.user);
      const at = Date.now();
      return {
        ship: locked,
        last: await lastExpeditionResult(tx, playerId),
        nowMs: at,
        permit: regionH3 ? await runPermit(tx, playerId, regionH3, at) : undefined
      };
    });
    if (permit === null) {
      return reply.code(409).send({ error: 'This week\'s run on this shellworld is used.', code: 'shellworld_run_used' });
    }
    // The engine refuses a manifest issued less than the clock skew allowance after the pilot's last expedition ended,
    // so none is signed before then: the client waits and asks again.
    const notBeforeMs = last ? last.completedAt.getTime() + CREW_MANIFEST_CLOCK_SKEW_MS : 0;
    if (nowMs < notBeforeMs) {
      return reply.code(409).send({
        error: 'The last expedition ended too recently for a new crew manifest.',
        code: 'crew_manifest_too_soon',
        not_before_ms: notBeforeMs,
        retry_after_ms: notBeforeMs - nowMs
      });
    }
    const manifest = buildCrewManifest({
      issuerKeyId: key.keyId,
      pilotId: playerId,
      ship,
      lastClaimNonce: last ? Buffer.from(last.nonceHex, 'hex') : Buffer.alloc(0),
      nowMs,
      shellworldRun: permit
    });
    return { manifest: signCrewManifest(key, manifest) };
  });

  fastify.post('/expeditions/settle', { schema: settleSchema, config: { docked: 'none' }, attachValidation: true, preHandler: fastify.requireClaimKey }, async (request, reply) => {
    const playerId = request.user.sub;
    const nowMs = Date.now();

    // Stateless checks first, so a refused claim touches nothing. The claim is read from its signed fields alone, so
    // nothing the client adds to or respells in the JSON decides what happens to an authentic claim.
    const claim = normalizeAwayTeamClaim(request.body?.claim);
    if (!claim || claim.pilotId !== playerId || !awayTeamClaimIsAuthentic(claim, fastify.claimKey.key)) {
      if (request.validationError) throw request.validationError;
      return reply.code(403).send({ error: 'The away team claim is not valid for this pilot.', code: 'away_team_claim_invalid' });
    }
    // The engine's clock may only be ahead of ours for a while, so this is not a refusal for good and records nothing.
    // It also keeps every recorded result's end time at or below now plus the skew.
    if (claim.completedAtMs > BigInt(nowMs + EXPEDITION_MAX_FUTURE_SKEW_MS)) {
      return reply.code(400).send({ error: 'The away team claim is dated in the future.', code: 'away_team_claim_from_future', recorded: false });
    }
    const completedAt = new Date(Number(claim.completedAtMs));
    const nonceHex = awayTeamClaimNonceKey(claim);

    // An authentic claim with a signed field out of bounds can never be settled, whoever relays it and whenever:
    // nothing of it is applied, and it is recorded so it still counts as the pilot's expedition result.
    // ExpeditionRecord keeps the gross as a 32-bit Int, as the balance is; a claim beyond it could never be credited.
    const problem = awayTeamClaimProblem(claim)
      ?? (claim.rewardCredits > MAX_REWARD_CREDITS ? 'rewardCredits is above the credit cap' : null);
    if (problem) {
      const refused = await recordExpeditionRefusal(prisma, { playerId, nonceHex, completedAt, problem });
      if (refused.settled) return reply.code(409).send(replayOf(refused.settled, await settlementOfClaim(prisma, nonceHex)));
      request.log.warn({ nonceHex, problem }, 'An authentic away team claim can never be settled; recorded as refused.');
      return reply.code(409).send(refusalOf(refused.refusal, refused.replayed));
    }

    // An expired mission is closed first: it then counts only for an expedition finished before it expired.
    await closeExpiredMissions(prisma, playerId);

    let outcome;
    try {
      outcome = await prisma.$transaction(async (tx) => {
        let ship = await lockActiveShip(tx, request.user);
        // The pilot lock serialises this lookup with every other apply of the pilot's, so a nonce is applied once.
        const previous = await tx.expeditionRecord.findUnique({ where: { nonceHex } });
        if (previous) return { replayed: previous, shellworld: await settlementOfClaim(tx, nonceHex) };
        // A nonce recorded as refused for good is consumed: it is answered with that refusal, never settled later.
        const refusedBefore = await tx.expeditionRefusal.findUnique({ where: { nonceHex } });
        if (refusedBefore) return { refusedForGood: refusedBefore, replayed: true };

        // A site is landed once per pilot, and a shellworld run, which is not held to the site, is settled once. A
        // settled record is never withdrawn, so such a claim can never be settled: it is judged before anything
        // transient and recorded as refused, with nothing applied.
        const { systemH3, planetId, siteNodeH3 } = claim;
        let run = null;
        let unsettleable = null;
        if (claim.shellworld) {
          ({ run = null, problem: unsettleable = null } = await runOfResult(tx, playerId, claim.shellworld));
        } else if (await tx.expeditionRecord.findFirst({ where: { playerId, systemH3, planetId, siteNodeH3 }, select: { id: true } })) {
          unsettleable = SITE_ALREADY_LANDED;
        }
        if (unsettleable) {
          const refusal = await tx.expeditionRefusal.create({ data: { playerId, nonceHex, completedAt, problem: unsettleable } });
          return { refusedForGood: refusal, replayed: false };
        }

        // The engine knows who is aboard and fit only from a crew manifest, which a client may not send yet and which
        // is a snapshot from before the landing, so the away team is checked here: every member the claim names must
        // be active crew of this ship, not still incapacitated by an earlier trauma and not held by customs (unless
        // the expedition ended no later than the seizure, when they were still aboard for it), or have been permanently
        // removed from this pilot's roster. A removed member cannot come back, so the claim settles for the others
        // and what it holds for that member is discarded. Any other mismatch refuses the claim whole and records
        // nothing: the roster can change back, and standing a hurt member down does not shed what the claim does to them.
        const aboard = new Map(ship.crew.map((member) => [member.id, member]));
        const missing = claim.crewStates.filter((state) => !aboard.has(state.crewId)).map((state) => state.crewId);
        const departed = new Set(missing.length > 0
          ? (await tx.departedCrew.findMany({ where: { playerId, crewId: { in: missing } } })).map((row) => row.crewId)
          : []);
        const notAboard = missing.filter((crewId) => !departed.has(crewId));
        if (notAboard.length > 0) {
          return {
            refusal: { error: 'The away team names crew who are not active crew of this ship.', code: 'away_team_crew_not_aboard', crew_ids: notAboard }
          };
        }
        const team = claim.crewStates.filter((state) => aboard.has(state.crewId));
        const traumatized = team.filter((state) => aboard.get(state.crewId).traumaUntil?.getTime() > nowMs).map((state) => state.crewId);
        if (traumatized.length > 0) {
          return {
            refusal: { error: 'The away team names crew who are still recovering from trauma.', code: 'away_team_crew_traumatized', crew_ids: traumatized }
          };
        }

        // detainedUntil is the seizure plus DETENTION_MS.
        const detained = team.filter((state) => {
          const untilMs = aboard.get(state.crewId).detainedUntil?.getTime();
          return untilMs > nowMs && completedAt.getTime() > untilMs - DETENTION_MS;
        }).map((state) => state.crewId);
        if (detained.length > 0) {
          return {
            refusal: { error: 'The away team names crew who are held by customs.', code: 'away_team_crew_detained', crew_ids: detained }
          };
        }

        // The recovered lots join the pilot's current hold, which the lease token carries and so keeps small.
        const lots = toStoredLots(claim.recoveredLots);
        const lease = await currentLease(tx, playerId);
        if ((lease?.lots.length ?? 0) + lots.length > CARGO_MAX_LOTS) {
          return { refusal: { error: 'The hold has no room for the recovered cargo.', code: 'cargo_hold_full' } };
        }

        // Only the away team earns a wage from the expedition, as the working crew do from a mission: each takes its
        // effective share, together at most MAX_TOTAL_WAGE_BP, a member at morale 0 (resigned) none.
        const payroll = team.map((state) => aboard.get(state.crewId)).filter((member) => member.morale > 0);
        const payout = deductCrewRevenueShare(payroll, ship.traits, claim.rewardCredits);
        // Guarded increment; throwing rolls the whole settlement back, so the claim stays redeemable once the
        // balance allows.
        const credited = await changeCredits(tx, playerId, payout.netCredits, {
          reason: CREDIT_REASONS.EXPEDITION, referenceId: nonceHex,
          where: { credits: { lte: MAX_REWARD_CREDITS - payout.netCredits } }
        });
        if (credited === null) throw OVERFLOW;

        const captain = claim.captainXp > 0
          ? await awardCaptainXp(tx, ship.captain, claim.captainXp, { traits: ship.traits })
          : { xpGained: 0, currentLevel: ship.captain.level };

        // Each deployed member's morale and seniority move by what the engine signed, under the shared rules (quirk and
        // captain traits); a member who suffered trauma is incapacitated for EXPEDITION_TRAUMA_DURATION_MS. A Loyalist
        // earns its home bonus when the expedition's mission is for its home faction.
        const factions = await expeditionFactions(tx, playerId, claim.missionId ?? '', Number(claim.completedAtMs));
        const mission = { kind: SETTLEMENT.MISSION, sponsorFactionId: factions?.sponsorId ?? null };
        const traumaUntil = new Date(nowMs + EXPEDITION_TRAUMA_DURATION_MS);
        const crewEffects = [];
        for (const state of team) {
          const member = aboard.get(state.crewId);
          const morale = moraleAfterChange(member, state.moraleDelta, ship.traits);
          const seniorityXp = addSeniorityXp(member.seniorityXp, seniorityXpGain(member, state.seniorityXpEarned, mission, ship.traits));
          const data = { morale, seniorityXp };
          if (state.sufferedTrauma) {
            Object.assign(data, { traumaUntil, traumaType: state.traumaType });
          }
          await tx.crewMember.update({ where: { id: member.id }, data });
          crewEffects.push({
            crew_id: member.id,
            crew_class: member.crewClass,
            morale_before: member.morale,
            morale,
            ...shoreContactsNote(member.morale, morale, moraleAfterChange(member, state.moraleDelta, withoutShoreContacts(ship.traits))),
            morale_band: moraleBand(morale, member.quirkId),
            seniority_xp_earned: seniorityXp - member.seniorityXp,
            seniority_xp: seniorityXp,
            ...(state.sufferedTrauma && { trauma: { type: state.traumaType, until: data.traumaUntil.toISOString() } }),
            wage_share_credits: payout.crewPayouts.find((entry) => entry.crewId === member.id)?.shareCredits ?? 0
          });
        }

        // The sponsor's and the rival's standing move together, as a mission completion moves them.
        // C4_FACTION_ENVOY raises the sponsor's gain, as at a completion.
        const sponsorDelta = withSkillReputationBonus(claim.sponsorReputationDelta, ship.traits);
        const rivalDelta = claim.rivalReputationDelta;
        if (factions && (sponsorDelta !== 0 || rivalDelta !== 0)) {
          await adjustMissionReputation(
            tx, playerId, factions.sponsorId, sponsorDelta, factions.rivalId, rivalDelta,
            { reason: LEDGER_REASONS.EXPEDITION_SETTLED, missionId: claim.missionId || null }
          );
        }

        // A hold that gains cargo becomes a new lease, as in POST /game/cargo/clear-export: the engine session never
        // loaded the recovered lots, so its next record would overwrite a lease that merely changed in place.
        const recovered = lots.length > 0
          ? await tx.cargoLease.create({
            data: { id: randomUUID(), playerId, generation: (lease?.generation ?? 0) + 1, lots: [...(lease?.lots ?? []), ...lots] }
          })
          : null;

        const record = await tx.expeditionRecord.create({
          data: {
            playerId,
            spaceshipId: ship.id,
            systemH3,
            planetId,
            siteNodeH3,
            missionId: claim.missionId || null,
            outcomeTier: claim.outcomeTier,
            grossCredits: claim.rewardCredits,
            crewWageShareCredits: payout.crewShareCredits,
            netCredits: payout.netCredits,
            // The XP the captain was awarded (after doctrines and the cap), which always fits the column.
            captainXp: captain.xpGained,
            sponsorRepChange: factions?.sponsorId ? sponsorDelta : 0,
            rivalRepChange: rivalDelta,
            nonceHex,
            completedAt
          }
        });

        // The run's settlement and the core's blueprint commit with the rest of the claim, or not at all.
        const shellworld = run && await settleRun(tx, playerId, run, claim.shellworld, nonceHex, new Date(nowMs));

        // A site settled during onboarding M7 is the one it asked for.
        await recordOnboardingExpedition(tx, playerId);

        // The token carries the crew and standings as they now stand.
        ship = { ...ship, crew: await activeCrewOf(tx, ship.id), factions: await factionsClaim(tx, playerId) };
        const { credits } = await tx.player.findUnique({ where: { id: playerId }, select: { credits: true } });
        // Signed inside the transaction: if building the answer fails, the settlement and the new lease roll back with it.
        const { ship_attributes: shipAttributes } = toLoadout(ship.id, ship.components, ship.passengersAboard, ship.traits, ship.crew);
        const token = await reissueToken(fastify, request, shipAttributes, ship.factions,
          recovered ? { cargo: { lease_id: recovered.id, lots: recovered.lots } } : {}, tx);
        return {
          body: {
            ...settlementOf(record),
            credits,
            crew_payouts: payout.crewPayouts,
            xp_awarded: captain.xpGained,
            captain_level: captain.currentLevel,
            crew: crewEffects,
            reputation: factions
              ? { sponsor_faction_id: factions.sponsorId, rival_faction_id: factions.rivalId, standings: await standingsOf(tx, playerId) }
              : null,
            recovered_lots: lots.length,
            lots: (recovered ?? lease)?.lots ?? [],
            recorded: true,
            replayed: false,
            ...(shellworld && { shellworld }),
            token
          }
        };
      }, SETTLEMENT_TRANSACTION);
    } catch (err) {
      if (err !== OVERFLOW) throw err;
      return reply.code(409).send({ error: 'The expedition would overflow the credit balance.', code: 'credit_overflow', recorded: false });
    }

    if (outcome.refusal) return reply.code(409).send({ ...outcome.refusal, recorded: false });
    if (outcome.refusedForGood) return reply.code(409).send(refusalOf(outcome.refusedForGood, outcome.replayed));
    if (outcome.replayed) return reply.code(409).send(replayOf(outcome.replayed, outcome.shellworld));
    return outcome.body;
  });
}
