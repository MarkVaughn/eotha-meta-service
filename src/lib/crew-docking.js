import { createHash } from 'node:crypto';
import {
  FLAKY_UNDOCK_LEAVE_CHANCE, FLIGHT_STIPEND_AFTER_MS, FLIGHT_STIPEND_CREDITS,
  MAX_ARREARS_CREDITS, MAX_COUNTED_FLIGHT_LEG_MS, MORALE_DECAY_DEFERRED_PAY, MORALE_GAIN_PAY_ARREARS,
  NOMINAL_MORALE_THRESHOLD, QUIRKS, RANKS, SHORE_LEAVE_COOLDOWN_MS, SHORE_LEAVE_DECAY_INTERVAL_MS,
  SHORE_LEAVE_GRACE_MS, SHORE_LEAVE_OUTPOST_GAIN, SHORE_LEAVE_STATION_GAIN, effectiveMorale, inHomeSpace
} from '../config/crew.js';
import {
  moraleAfterCappedGain, moraleAfterLoss, restedMoraleCap, shoreContactsNote, withoutShoreContacts
} from '../config/crew-morale.js';
import { activeCrewOf, recordCrewSettlement, removeCrew, standbyCrewOf } from './crew.js';
import { CREDIT_REASONS, changeCredits } from './credits.js';
import { stationServices } from './outfitting-station.js';

// The fatigue intervals `ms` of flight amounts to for `member`. A HOME_BOUND one tires faster (its
// `awayFatigueMult` on the flight time) while the dock it ends at, the one governed by
// `controllingFactionId`, is outside its home faction's space.
export const fatigueIntervals = (ms, member = {}, controllingFactionId = '') => {
  const quirk = QUIRKS[member.quirkId];
  const flightMs = quirk?.awayFatigueMult && !inHomeSpace(member, controllingFactionId) ? ms * quirk.awayFatigueMult : ms;
  return Math.floor(Math.max(0, flightMs - SHORE_LEAVE_GRACE_MS * (quirk?.enduranceMult ?? 1)) / SHORE_LEAVE_DECAY_INTERVAL_MS);
};

// The stop a sale without a receipt is filed under: the later of the last recorded docking and undock, else 0.
const crewStopMs = (ship) => [ship.lastCrewDockedAtMs, ship.lastCrewUndockedAtMs]
  .reduce((latest, at) => (at != null && at > latest ? at : latest), 0n);

/** The kind of dock shore leave is taken at, from the `dockClass` the docked `receipt` signs; unknown is a station. */
export const dockLeaveKind = (receipt) => (stationServices.isOutpost(receipt) ? 'OUTPOST' : 'STATION');

// `flightMult` is the share of the counted flight that stays counted after the leave. A HOME_BOUND
// member's gain and rested cap depend on whether `controllingFactionId`, the faction the docked receipt
// signs as governing the dock ('' for an independent system), is its home faction.
export function shoreLeaveTerms(crew, kind = 'STATION', member = {}, controllingFactionId = '') {
  const galley = crew.some((m) => m.crewClass === 'CHEF' && RANKS.indexOf(m.rank) >= 1 && effectiveMorale(m) >= NOMINAL_MORALE_THRESHOLD && !m.detained);
  const quirk = QUIRKS[member.quirkId];
  const stationLeave = kind === 'STATION' || galley;
  const territorial = quirk?.homeStationGain !== undefined;
  const home = territorial && inHomeSpace(member, controllingFactionId);
  const base = territorial
    ? (stationLeave ? (home ? quirk.homeStationGain : quirk.awayStationGain) : (home ? quirk.homeOutpostGain : quirk.awayOutpostGain))
    : stationLeave ? SHORE_LEAVE_STATION_GAIN : quirk?.outpostGain ?? SHORE_LEAVE_OUTPOST_GAIN;
  return {
    gain: base + (quirk?.shoreLeaveDelta ?? 0),
    flightMult: stationLeave ? 0 : 0.5,
    cap: home ? Math.max(restedMoraleCap(crew), quirk.homeRestedCap) : restedMoraleCap(crew)
  };
}

/** Stable 10% roll: UUID strings and the decimal 15-minute window, concatenated in plan order. */
export function flakyDeparture(member, stationId, nowMs) {
  if (member.quirkId !== 'Q12' || member.morale >= 85) return false;
  const digest = createHash('sha256').update(`flaky_undock_v1${member.id}${stationId}${Math.floor(nowMs / 900_000)}`).digest();
  return digest.readUInt32BE(0) / 0x1_0000_0000 < FLAKY_UNDOCK_LEAVE_CHANCE;
}

// Only working crew aboard roll, once per signed undock (src/lib/departure.js: `receipt.dockedEntityId` is the station
// cast off from and `nowMs` the receipt's `undockedAtMs`). Resigned members await explicit shore leave; held (`detained`) ones are not aboard. The approved
// roll is unchanged. `docking`, when the same transaction also docked the ship, lets a departing member's
// just-charged flight stipend be refunded.
export async function recordFlakyDeparture(tx, ship, receipt, nowMs, docking) {
  const departed = [];
  for (const m of ship.crew) {
    if (m.morale <= 0 || m.detained || !flakyDeparture(m, receipt.dockedEntityId, nowMs)) continue;
    departed.push(m);
  }
  if (departed.length) {
    const ids = departed.map((m) => m.id);
    await removeCrew(tx, ship.playerId, ids);
    const charged = (docking?.effects ?? []).filter((effect) => ids.includes(effect.crewId) && effect.stipendPaid);
    const refund = charged.reduce((sum, effect) => sum + effect.stipendCredits, 0);
    // These amounts were deducted moments ago in this same transaction, so refund cannot overflow.
    if (refund) await changeCredits(tx, ship.playerId, refund, { reason: CREDIT_REASONS.CREW_STIPEND_REFUND, referenceId: ship.id });
    for (const effect of charged) effect.stipendRefundedCredits = effect.stipendCredits;
  }
  return { ship: { ...ship, crew: ship.crew.filter((m) => !departed.includes(m)) }, departed: departed.map((m) => m.id) };
}

/**
 * Under the pilot lock, after receipt verification. New docks consume flight/fatigue/recovery once.
 * A member customs hold (`detained`) is not aboard: the docking changes nothing for them and lists no effect,
 * so a stipend already pending waits for the first docking after their release. The ship's counted flight and
 * cooldowns run on, and only flight counted after the release tires them.
 * The captain caps counted flight at two hours per leg (the raw signed baseline still advances).
 * Implicit docks NEVER delete resigned crew or restore their morale. Only explicit shore leave,
 * with allowDeparture, resolves active AND standby resignations. It may resolve pending zeros at
 * the already consumed current dock without replaying flight/recovery. Old docks remain no-ops.
 * A pending stipend is not charged until the member stays, making rescue independent of route order.
 * The answer says when a new docking here next gives free leave (`nextLeaveAtMs`, absent with no leave on record),
 * applied or not.
 */
export async function recordCrewDock(tx, ship, receipt, {
  payResignedArrears = false, allowDeparture = false, payoutSettled = false
} = {}) {
  const at = BigInt(receipt.dockedAtMs);
  const last = ship.lastCrewDockedAtMs;
  const where = { spaceshipId_stationId: { spaceshipId: ship.id, stationId: receipt.dockedEntityId } };
  const previous = await tx.crewShoreLeave.findUnique({ where });
  // A row shore pay created holds lastLeaveAtMs 0: no leave was taken there.
  const nextLeave = (lastLeaveAtMs) => (lastLeaveAtMs ? { nextLeaveAtMs: Number(lastLeaveAtMs) + SHORE_LEAVE_COOLDOWN_MS } : {});
  const unapplied = () => ({ ship, docking: { applied: false, ...nextLeave(previous?.lastLeaveAtMs) } });
  if (last != null && at < last) return unapplied();
  const newDock = last == null || at > last;
  const standby = allowDeparture ? (await standbyCrewOf(tx, ship.playerId)).filter((m) => m.morale === 0) : [];
  if (!newDock && (!allowDeparture || (!ship.crew.some((m) => m.morale === 0 && !m.detained) && !standby.length))) {
    return unapplied();
  }
  // Flight runs from the last applied undock, when one follows the previous dock (or no dock was recorded), to
  // this dock; otherwise the dock-to-dock gap approximates it, dwell time included.
  const undocked = ship.lastCrewUndockedAtMs;
  const legStart = undocked != null && (last == null || undocked >= last) ? undocked : last;
  const gap = legStart == null || !newDock ? 0 : Number(at > legStart ? at - legStart : 0n);
  const elapsed = Math.min(MAX_COUNTED_FLIGHT_LEG_MS, gap);
  const flight = Math.min(2_147_483_647, ship.flightMsSinceLeave + elapsed);
  const paidDuringLeg = last != null && ship.lastCrewPayoutAtMs != null
    && ship.lastCrewPayoutAtMs > last && ship.lastCrewPayoutAtMs <= at;
  const stipendDue = newDock && elapsed > FLIGHT_STIPEND_AFTER_MS && !payoutSettled && !paidDuringLeg;
  const effects = [];
  const departed = [];
  const rescued = new Set();
  // Kept aboard, but only the requested rescue would have kept them without Shore Contacts.
  const bareRescued = new Set();
  // Rescued here, but without Shore Contacts earlier rescues would have left too few credits.
  const bareStranded = new Set();
  // Rescue credits a leave without Shore Contacts would have spent beyond what this one has.
  let bareSpent = 0;
  const aboard = new Set(ship.crew.map((m) => m.id));
  const survivors = [];
  // Each member's morale as it would be without Shore Contacts.
  const bareTraits = withoutShoreContacts(ship.traits);
  const bare = new Map();
  const loseMorale = (member, raw) => {
    bare.set(member.id, moraleAfterLoss({ ...member, morale: bare.get(member.id) ?? member.morale }, raw, bareTraits));
    member.morale = moraleAfterLoss(member, raw, ship.traits);
  };
  const spend = async (amount, reason, referenceId) => amount <= MAX_ARREARS_CREDITS
    && await changeCredits(tx, ship.playerId, -amount, { reason, referenceId }) !== null;

  for (const original of [...ship.crew, ...standby]) {
    const member = { ...original };
    // Still on the roster and in their berth, so the rested cap and leave terms below read them as before.
    if (member.detained) {
      survivors.push(member);
      continue;
    }
    const active = aboard.has(member.id);
    const fatigue = newDock && active
      ? fatigueIntervals(flight, member, receipt.controllingFactionId) - fatigueIntervals(ship.flightMsSinceLeave, member, receipt.controllingFactionId) : 0;
    for (let i = 0; i < Math.min(100, fatigue); i++) loseMorale(member, 5);
    const effect = { crewId: member.id, moraleBefore: original.morale, fatigueIntervals: fatigue };
    // Resigned crew earn no fresh wages/stipends; retain an already pending flight stipend.
    let stipend = member.pendingStipendCredits || (stipendDue && active && original.morale > 0 ? FLIGHT_STIPEND_CREDITS[member.rank] : 0);
    member.pendingStipendCredits = 0;
    if (member.morale > 0 && stipend) {
      effect.stipendCredits = stipend;
      effect.stipendPaid = await spend(stipend, CREDIT_REASONS.CREW_STIPEND, member.id);
      if (!effect.stipendPaid) {
        member.unpaidArrearsCredits = Math.min(MAX_ARREARS_CREDITS, member.unpaidArrearsCredits + stipend);
        loseMorale(member, MORALE_DECAY_DEFERRED_PAY);
      }
      stipend = 0;
    }
    if (member.morale === 0) {
      if (!allowDeparture) {
        member.pendingStipendCredits = stipend;
        effect.resignationPending = true;
      } else {
        let saved = false;
        if (payResignedArrears) {
          const player = await tx.player.findUnique({ where: { id: ship.playerId }, select: { credits: true } });
          const stipendPaid = player.credits >= stipend;
          const arrears = Math.min(MAX_ARREARS_CREDITS, member.unpaidArrearsCredits + (stipendPaid ? 0 : stipend));
          const rescueCredits = 2 * arrears;
          const cost = rescueCredits + (stipendPaid ? stipend : 0);
          saved = await spend(cost, CREDIT_REASONS.CREW_RESCUE, member.id);
          if (saved) {
            effect.rescueCredits = rescueCredits;
            if (stipend) Object.assign(effect, { stipendCredits: stipend, stipendPaid });
            member.unpaidArrearsCredits = 0;
            rescued.add(member.id);
            if (player.credits - bareSpent < cost) {
              bareStranded.add(member.id);
              bareSpent -= cost;
            }
          }
        }
        if (!saved) {
          await removeCrew(tx, ship.playerId, [member.id]);
          departed.push(member.id);
          effects.push({ ...effect, morale: 0, departed: true });
          continue;
        }
      }
    }
    if (payResignedArrears && allowDeparture && member.morale > 0 && bare.get(member.id) === 0) {
      const player = await tx.player.findUnique({ where: { id: ship.playerId }, select: { credits: true } });
      const cost = 2 * member.unpaidArrearsCredits;
      if (cost <= MAX_ARREARS_CREDITS && player.credits - bareSpent >= cost) {
        bareRescued.add(member.id);
        bareSpent += cost;
      }
    }
    survivors.push(member);
    effects.push(effect);
  }

  const currentCrew = survivors.filter((m) => aboard.has(m.id));
  const cap = restedMoraleCap(currentCrew);
  const recovery = newDock && (!previous || at - previous.lastLeaveAtMs >= BigInt(SHORE_LEAVE_COOLDOWN_MS));
  // Freeze overrides before recovery; a recovering Chef cannot raise later members' caps by order.
  const kind = dockLeaveKind(receipt);
  const leaveTerms = new Map(currentCrew.map((m) => [m.id, shoreLeaveTerms(currentCrew, kind, m, receipt.controllingFactionId)]));
  // The same for every member: the leave clears the counted flight, or halves it at an outpost with no galley.
  const { flightMult } = shoreLeaveTerms(currentCrew, kind);
  for (const member of survivors) {
    if (member.detained) continue;
    if (rescued.has(member.id)) {
      // Exactly one arrears recovery gain, never an additional station gain at the same dock.
      const arrearsCap = leaveTerms.get(member.id)?.cap ?? cap;
      const without = bare.get(member.id);
      if (without !== undefined && !bareStranded.has(member.id)) bare.set(member.id, moraleAfterCappedGain({ ...member, morale: without }, MORALE_GAIN_PAY_ARREARS, arrearsCap));
      member.morale = moraleAfterCappedGain(member, MORALE_GAIN_PAY_ARREARS, arrearsCap);
    } else if (recovery && aboard.has(member.id) && member.morale > 0) {
      const terms = leaveTerms.get(member.id);
      const without = bare.get(member.id);
      if (without > 0) bare.set(member.id, moraleAfterCappedGain({ ...member, morale: without }, terms.gain, terms.cap));
      member.morale = moraleAfterCappedGain(member, terms.gain, terms.cap);
    }
    await tx.crewMember.update({ where: { id: member.id }, data: {
      morale: member.morale, unpaidArrearsCredits: member.unpaidArrearsCredits, pendingStipendCredits: member.pendingStipendCredits
    } });
    const effect = effects.find((e) => e.crewId === member.id);
    effect.morale = member.morale;
    if (bareRescued.has(member.id)) {
      const arrearsCap = leaveTerms.get(member.id)?.cap ?? cap;
      bare.set(member.id, moraleAfterCappedGain({ ...member, morale: 0 }, MORALE_GAIN_PAY_ARREARS, arrearsCap));
    }
    Object.assign(effect, shoreContactsNote(effect.moraleBefore, member.morale, bare.get(member.id) ?? member.morale));
  }
  let data = {};
  if (newDock) {
    if (recovery) await tx.crewShoreLeave.upsert({ where,
      create: { spaceshipId: ship.id, stationId: receipt.dockedEntityId, lastLeaveAtMs: at }, update: { lastLeaveAtMs: at } });
    data = { lastCrewDockedAtMs: at, crewPayoutSinceDock: false, flightMsSinceLeave: recovery ? Math.floor(flight * flightMult) : flight,
      ...(recovery && { lastLeaveStationId: receipt.dockedEntityId, lastLeaveAt: new Date(receipt.dockedAtMs) }) };
    await tx.spaceship.update({ where: { id: ship.id }, data });
    // Ore sold at this stop before anything recorded its docking is part of this docking's job.
    const stop = crewStopMs(ship);
    if (stop !== last && stop <= at) {
      await tx.crewMember.updateMany({ where: { playerId: ship.playerId, saleDockedAtMs: stop }, data: { saleDockedAtMs: at } });
    }
  }
  return { ship: { ...ship, ...data, crew: await activeCrewOf(tx, ship.id) }, docking: {
    applied: true, flightMs: elapsed, receiptGapMs: gap, recovery, ...nextLeave(recovery ? at : previous?.lastLeaveAtMs), effects, departed
  } };
}

/**
 * Inside the transaction selling a chart or ore, holding the pilot's lock: records the docking of `dockedReceipt`,
 * when the sale carries one, and then what the sale does to the crew (recordCrewSettlement). The docking comes
 * first so that its leave is the same whichever sale of the docking records it. A sale without a receipt belongs to
 * the stop the ship is at (crewStopMs), and joins that stop's docking when it is recorded later. `payroll` is who the sale's cut was split over, each settled as stored after the
 * docking. Returns `{ ship, docking, settled }`; `docking` is absent without a receipt.
 */
export async function recordCrewSale(tx, ship, payroll, { dockedReceipt, settlement, payout, deferred }) {
  const dock = dockedReceipt ? await recordCrewDock(tx, ship, dockedReceipt, { payoutSettled: true }) : { ship };
  let members = payroll;
  if (dock.docking?.applied) {
    const rows = await tx.crewMember.findMany({ where: { id: { in: payroll.map((member) => member.id) } } });
    const stored = new Map(rows.map((row) => [row.id, row]));
    members = payroll.map((member) => ({ ...member, ...stored.get(member.id) }));
  }
  const saleDockedAtMs = dockedReceipt ? BigInt(dockedReceipt.dockedAtMs) : crewStopMs(ship);
  const settled = await recordCrewSettlement(tx, dock.ship, members, { settlement, payout, deferred, saleDockedAtMs });
  return { ship: { ...dock.ship, crew: settled.crew }, docking: dock.docking, settled };
}
