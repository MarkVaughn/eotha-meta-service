// A trail as it is read. The stored trail is the union of the engine's claims (MegastructureTrailRecord, one per thing
// that happened), and everything here is derived from them, so the order the claims arrived in changes nothing. Applying
// a claim is src/lib/megastructure-trail.js.
import { cellToLatLng, greatCircleDistance } from 'h3-js';
import { MAX_TRAIL_BEARINGS, MAX_TRAIL_CLAIM_ENTRIES, TRAIL_EVENT } from '../config/megastructure.js';
import { megastructureKindToJSON } from './contracts/penalty/eotha/common/v1/sector.js';
import {
  MegastructureTrailStep, megastructureTrailEventToJSON, megastructureTrailStepToJSON
} from './contracts/penalty/eotha/rtse/v1/megastructure.js';

const STEP = Object.freeze({
  RUMOUR: MegastructureTrailStep.MEGASTRUCTURE_TRAIL_STEP_RUMOUR,
  EVIDENCE: MegastructureTrailStep.MEGASTRUCTURE_TRAIL_STEP_EVIDENCE,
  LOCATED: MegastructureTrailStep.MEGASTRUCTURE_TRAIL_STEP_LOCATED,
  FOUND: MegastructureTrailStep.MEGASTRUCTURE_TRAIL_STEP_FOUND
});

// Whether `trail` is one of the journal's: a clue reached the pilot, and it did so before the structure was found. One
// found with no such clue counts as found and is no trail.
export const isTrail = (trail) =>
  trail.firstClueAtMs !== null && (trail.foundAtMs === null || trail.firstClueAtMs < trail.foundAtMs);

// Records in the order their claims were issued, whatever order they arrived in.
const byIssue = (a, b) => Number(a.issuedAtMs - b.issuedAtMs) || a.sourceKey.localeCompare(b.sourceKey);

/**
 * The state of `trail` (a MegastructureTrail row with its `records`): `{ step, tries, cellH3, systemH3, bearings,
 * evidenceChancePct, evidenceGuaranteedTry }`. A value not known yet is '', 0 or empty.
 */
export function trailState(trail) {
  const of = (...events) => trail.records
    .filter((record) => events.includes(record.event))
    .sort(byIssue);
  const bearings = [];
  for (const line of of(TRAIL_EVENT.BEARING, TRAIL_EVENT.LOCATED)) {
    if (bearings.length < MAX_TRAIL_BEARINGS && !bearings.some((held) => held.bearingSystemH3 === line.bearingSystemH3)) bearings.push(line);
  }
  const cellH3 = of(TRAIL_EVENT.EVIDENCE, TRAIL_EVENT.BEARING, TRAIL_EVENT.LOCATED)[0]?.cellH3 ?? '';
  const systemH3 = of(TRAIL_EVENT.LOCATED, TRAIL_EVENT.ARRIVED)[0]?.systemH3 ?? '';
  const rumour = of(TRAIL_EVENT.RUMOUR)[0];
  const step = trail.foundAtMs !== null ? STEP.FOUND : systemH3 ? STEP.LOCATED : cellH3 ? STEP.EVIDENCE : STEP.RUMOUR;
  return {
    step,
    tries: of(TRAIL_EVENT.NO_EVIDENCE).length,
    cellH3,
    systemH3,
    bearings,
    evidenceChancePct: rumour?.evidenceChancePct ?? 0,
    evidenceGuaranteedTry: rumour?.evidenceGuaranteedTry ?? 0
  };
}

/** `trail` as the journal sends it (eotha-contracts `MegastructureTrail`, snake_case, enums by name). */
export function journalTrail(trail) {
  const state = trailState(trail);
  return {
    kind: megastructureKindToJSON(trail.kind),
    region_h3: trail.regionH3,
    step: megastructureTrailStepToJSON(state.step),
    tries: state.tries,
    cell_h3: state.cellH3,
    system_h3: state.systemH3,
    bearings: state.bearings.map((line) => ({
      system_h3: line.bearingSystemH3,
      latitude: line.bearingLatitude,
      longitude: line.bearingLongitude,
      bearing_deg: line.bearingDeg
    })),
    evidence_chance_pct: state.evidenceChancePct,
    evidence_guaranteed_try: state.evidenceGuaranteedTry,
    clues: trail.records.filter((record) => record.text).sort(byIssue).map((record) => ({
      event: megastructureTrailEventToJSON(record.event),
      text: record.text,
      issued_at_ms: Number(record.issuedAtMs)
    }))
  };
}

// The entries of `rows` whose regions are nearest `position` ({ latitude, longitude }, or null for none stored), at
// most MAX_TRAIL_CLAIM_ENTRIES.
function nearest(rows, position) {
  if (rows.length <= MAX_TRAIL_CLAIM_ENTRIES || !position) return rows.slice(0, MAX_TRAIL_CLAIM_ENTRIES);
  const from = [position.latitude, position.longitude];
  return rows
    .map((row) => ({ row, distance: greatCircleDistance(from, cellToLatLng(row.regionH3), 'm') }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_TRAIL_CLAIM_ENTRIES)
    .map(({ row }) => row);
}

/**
 * `db` is the Prisma client or an open transaction. The trail claims of the pilot's session token (eotha-contracts
 * "Session token claims", snake_case): `megastructure_trails`, the open trails, and `megastructures_found`, the regions of
 * the structures found, with or without a trail; each the entries nearest the ship's stored position, and left out when
 * there are none.
 */
export async function trailTokenClaims(db, playerId) {
  const rows = await db.megastructureTrail.findMany({
    where: { playerId },
    select: { regionH3: true, foundAtMs: true, firstClueAtMs: true },
    orderBy: { regionH3: 'asc' }
  });
  if (rows.length === 0) return {};
  const position = await db.pilotShipState.findUnique({ where: { playerId }, select: { latitude: true, longitude: true } });
  const found = nearest(rows.filter((row) => row.foundAtMs !== null), position);
  const open = nearest(rows.filter((row) => row.foundAtMs === null && isTrail(row)), position);
  const trails = open.length === 0 ? [] : await db.megastructureTrail.findMany({
    where: { playerId, regionH3: { in: open.map((row) => row.regionH3) } },
    include: { records: true },
    orderBy: { regionH3: 'asc' }
  });
  return {
    ...(trails.length > 0 && {
      megastructure_trails: trails.map((trail) => {
        const { step, tries, bearings } = trailState(trail);
        return {
          region_h3: trail.regionH3,
          step,
          tries,
          ...(bearings.length > 0 && { bearing_system_h3: bearings[0].bearingSystemH3 })
        };
      })
    }),
    ...(found.length > 0 && { megastructures_found: found.map((row) => row.regionH3) })
  };
}
