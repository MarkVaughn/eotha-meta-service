import { randomBytes, sign } from 'node:crypto';
import { MAX_CAPTAIN_LEVEL } from '../config/captain.js';
import { MAX_CREW_LUCK, MAX_CREW_MORALE, RANKS, effectiveMorale } from '../config/crew.js';
import { CREW_MANIFEST_LIFETIME_MS } from '../config/expedition.js';
import { H3_PATTERN } from '../config/patterns.js';
import { SHELLWORLD_RUN_ID_BYTES } from '../config/shellworld.js';
import { isTraumatized } from './infirmary.js';

export const AWAY_CREW_MANIFEST_DOMAIN = Buffer.from('EOTHA_AWAY_CREW_MANIFEST_V1', 'utf8'); // 27 bytes
// The domain of a manifest that carries a shellworld run permit (eotha-contracts 1.88.0).
export const AWAY_CREW_MANIFEST_SHELLWORLD_DOMAIN = Buffer.from('EOTHA_AWAY_CREW_MANIFEST_V2', 'utf8'); // 27 bytes
const H3 = new RegExp(H3_PATTERN);

const NONCE_BYTES = 16;
const U32_MAX = 0xffff_ffff;

const lenPrefixed = (value) => {
  if (typeof value !== 'string') throw new Error('expected a string.');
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
const u64 = (value) => {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return buf;
};

const isU32 = (value) => Number.isInteger(value) && value >= 0 && value <= U32_MAX;

/**
 * Why the engine would reject `manifest` as malformed, or null: the well-formed rules a verifier applies to an
 * `AwayCrewManifest` (eotha-contracts `rtse/v1/expedition.proto`), so this service never signs one that cannot land.
 * `manifest` carries { issuerKeyId, pilotId, shipId, crew: [{ crewId, classId, rankId, quirkId, morale, seniorityXp,
 * luck }], captainLevel, issuedAtMs, expiresAtMs, nonce (16 bytes), lastClaimNonce (0 or 16 bytes) } and, for a
 * shellworld landing, shellworldRun: { regionH3, week, runId (16 bytes), coreClearedBefore }.
 */
export function crewManifestProblem(manifest) {
  if (!Buffer.isBuffer(manifest.nonce) || manifest.nonce.length !== NONCE_BYTES) return 'nonce must be 16 bytes';
  if (!Buffer.isBuffer(manifest.lastClaimNonce) || ![0, NONCE_BYTES].includes(manifest.lastClaimNonce.length)) {
    return 'lastClaimNonce must be empty or 16 bytes';
  }
  if (!Number.isSafeInteger(manifest.issuedAtMs) || manifest.issuedAtMs < 0) return 'issuedAtMs is out of bounds';
  if (!Number.isSafeInteger(manifest.expiresAtMs) || manifest.expiresAtMs < manifest.issuedAtMs
      || manifest.expiresAtMs > manifest.issuedAtMs + CREW_MANIFEST_LIFETIME_MS) {
    return 'expiresAtMs must be at most 5 minutes after issuedAtMs';
  }
  if (!isU32(manifest.captainLevel) || manifest.captainLevel > MAX_CAPTAIN_LEVEL) return 'captainLevel is out of bounds';
  if (!Array.isArray(manifest.crew)) return 'crew is not a list';
  for (const member of manifest.crew) {
    if (typeof member.crewId !== 'string' || member.crewId === '') return 'a crew member has no crewId';
    if (!RANKS.includes(member.rankId)) return 'rankId is not one of the three ranks';
    if (!isU32(member.morale) || member.morale > MAX_CREW_MORALE) return 'morale is out of bounds';
    if (!isU32(member.luck) || member.luck > MAX_CREW_LUCK) return 'luck is out of bounds';
    if (!isU32(member.seniorityXp)) return 'seniorityXp is out of bounds';
  }
  if (new Set(manifest.crew.map((member) => member.crewId)).size !== manifest.crew.length) return 'crew names a member twice';
  const run = manifest.shellworldRun;
  if (run) {
    if (typeof run.regionH3 !== 'string' || !H3.test(run.regionH3)) return 'shellworldRun.regionH3 is not a region cell';
    if (!isU32(run.week)) return 'shellworldRun.week is out of bounds';
    if (!Buffer.isBuffer(run.runId) || run.runId.length !== SHELLWORLD_RUN_ID_BYTES) return 'shellworldRun.runId must be 16 bytes';
  }
  return null;
}

/**
 * The bytes an `AwayCrewManifest` is signed over. Mirrors the layout in eotha-contracts `rtse/v1/expedition.proto` and
 * the vectors in `scripts/check-away-crew-manifest-vector.js` (EOTHA_AWAY_CREW_MANIFEST_V1): the 27 byte domain,
 * lp(issuer_key_id), lp(pilot_id), lp(ship_id), u32le crew count and per member, in list order, lp(crew_id) ||
 * lp(class_id) || lp(rank_id) || lp(quirk_id) || u32le morale || u32le seniority_xp || u32le luck, then u32le
 * captain_level, u64le issued_at_ms, u64le expires_at_ms, the 16 nonce bytes and u32le the length of last_claim_nonce
 * (0 or 16) followed by its bytes. A manifest with a shellworldRun is signed under the V2 domain, with lp(region_h3),
 * u32le week, the 16 run_id bytes and u8 core_cleared_before after those. Values are signed as they go on the wire: an empty quirk id or last claim nonce is
 * a zero length prefix. Throws on a manifest `crewManifestProblem` faults.
 */
export function canonicalCrewManifestPayload(manifest) {
  const problem = crewManifestProblem(manifest);
  if (problem) throw new Error(`Malformed crew manifest: ${problem}.`);
  const run = manifest.shellworldRun;
  return Buffer.concat([
    run ? AWAY_CREW_MANIFEST_SHELLWORLD_DOMAIN : AWAY_CREW_MANIFEST_DOMAIN,
    lenPrefixed(manifest.issuerKeyId),
    lenPrefixed(manifest.pilotId),
    lenPrefixed(manifest.shipId),
    u32(manifest.crew.length),
    ...manifest.crew.flatMap((member) => [
      lenPrefixed(member.crewId),
      lenPrefixed(member.classId),
      lenPrefixed(member.rankId),
      lenPrefixed(member.quirkId),
      u32(member.morale),
      u32(member.seniorityXp),
      u32(member.luck)
    ]),
    u32(manifest.captainLevel),
    u64(manifest.issuedAtMs),
    u64(manifest.expiresAtMs),
    manifest.nonce,
    u32(manifest.lastClaimNonce.length),
    manifest.lastClaimNonce,
    ...(run ? [lenPrefixed(run.regionH3), u32(run.week), run.runId, Buffer.from([run.coreClearedBefore ? 1 : 0])] : [])
  ]);
}

/**
 * The crew of `crew` (the active crew aboard, lockActiveShip's `ship.crew`) who are fit to land at `nowMs`: not
 * incapacitated by trauma and not held by customs. A resigned member (morale 0) is still listed, at morale 0.
 */
export const crewFitToLand = (crew, nowMs) => crew.filter((member) => !member.detained && !isTraumatized(member, nowMs));

// One member as the manifest states them. `morale` is the morale the member acts at (the Flying Colors shift
// included, as every other effect reads it) and `luck` the base luck: the engine applies the quirk's from `quirkId`.
const manifestMember = (member) => ({
  crewId: member.id,
  classId: member.crewClass,
  rankId: member.rank,
  quirkId: member.quirkId ?? '',
  morale: effectiveMorale(member),
  seniorityXp: member.seniorityXp,
  luck: member.luck
});

/**
 * The manifest `ship` (lockActiveShip's result) may land with at `nowMs`: its crew fit to land, its captain's level, a
 * fresh random nonce and `lastClaimNonce`, the 16 nonce bytes of the last expedition result recorded for the pilot
 * (an empty buffer when there is none). `shellworldRun` is the run permit of a shellworld landing (runPermit). It lives
 * CREW_MANIFEST_LIFETIME_MS.
 */
export const buildCrewManifest = ({ issuerKeyId, pilotId, ship, lastClaimNonce, nowMs, shellworldRun }) => ({
  issuerKeyId,
  pilotId,
  shipId: ship.id,
  crew: crewFitToLand(ship.crew, nowMs).map(manifestMember),
  captainLevel: Math.min(MAX_CAPTAIN_LEVEL, Math.max(1, ship.captain.level)),
  issuedAtMs: nowMs,
  expiresAtMs: nowMs + CREW_MANIFEST_LIFETIME_MS,
  nonce: randomBytes(NONCE_BYTES),
  lastClaimNonce,
  ...(shellworldRun && { shellworldRun })
});

/**
 * `manifest` signed with `key` (`{ keyId, privateKey }`, whose `keyId` must be the manifest's `issuerKeyId`), in the
 * wire form this service sends: the proto field names in snake_case, bytes as base64 (`last_claim_nonce` is `''` when
 * there is none), like a voucher.
 */
export function signCrewManifest(key, manifest) {
  if (manifest.issuerKeyId !== key.keyId) throw new Error('The manifest names another key than the one signing it.');
  const signature = sign(null, canonicalCrewManifestPayload(manifest), key.privateKey);
  return {
    issuer_key_id: manifest.issuerKeyId,
    pilot_id: manifest.pilotId,
    ship_id: manifest.shipId,
    crew: manifest.crew.map((member) => ({
      crew_id: member.crewId,
      class_id: member.classId,
      rank_id: member.rankId,
      quirk_id: member.quirkId,
      morale: member.morale,
      seniority_xp: member.seniorityXp,
      luck: member.luck
    })),
    captain_level: manifest.captainLevel,
    issued_at_ms: manifest.issuedAtMs,
    expires_at_ms: manifest.expiresAtMs,
    nonce: manifest.nonce.toString('base64'),
    last_claim_nonce: manifest.lastClaimNonce.toString('base64'),
    signature: signature.toString('base64'),
    ...(manifest.shellworldRun && {
      shellworld_run: {
        region_h3: manifest.shellworldRun.regionH3,
        week: manifest.shellworldRun.week,
        run_id: manifest.shellworldRun.runId.toString('base64'),
        core_cleared_before: manifest.shellworldRun.coreClearedBefore
      }
    })
  };
}
