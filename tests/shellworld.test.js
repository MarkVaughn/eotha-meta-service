// The shellworld's run of the week (eotha-contracts 1.88.0): the permit in the crew manifest, the start report, the V2
// claim and the core's blueprint.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { addCrew, app, call, closeApp, internalRtseHeaders, json, newPilot, voucherPublicKey } from './helpers.js';
import { records, refusals, settle, signedClaim } from './expedition-helpers.js';
import {
  awayTeamClaimIsAuthentic, awayTeamClaimProblem, canonicalAwayTeamClaimPayload, normalizeAwayTeamClaim
} from '../src/lib/expedition.js';
import { canonicalCrewManifestPayload } from '../src/lib/crew-manifest.js';
import { shellworldWeek, shellworldWeekStartMs } from '../src/lib/shellworld.js';
import { ShipStateReport, ShipStateReportAck, ShipStateReportStatus } from '../src/lib/contracts/ship-state.js';

before(async () => { await app.ready(); });
after(closeApp);

const goldenOf = (name) => {
  const golden = JSON.parse(readFileSync(new URL(`./fixtures/contracts/relay/${name}`, import.meta.url), 'utf8'));
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(golden.public_key_hex, 'hex')]), format: 'der', type: 'spki'
  });
  return { ...golden, key };
};

const REGION = '85283083fffffff';
const REGION_2 = '85283087fffffff';
const REGION_3 = '8528308bfffffff';
const [WENT_HOME, CORE_CLEARED] = [1, 2];

const manifestFor = (pilot, regionH3) => call(pilot, 'POST', '/game/expeditions/crew-manifest', { shellworldRegionH3: regionH3 });
const permitFor = async (pilot, regionH3 = REGION) => {
  const res = await manifestFor(pilot, regionH3);
  assert.equal(res.statusCode, 200, res.body);
  return json(res).manifest.shellworld_run;
};
const terms = async (pilot, regionH3 = REGION) => json(await call(pilot, 'GET', `/game/shellworld?regionH3=${regionH3}`));

async function report(pilot, starts, stateOrder = '1000') {
  const message = ShipStateReport.create({
    pilotId: pilot.id,
    state: { position: { latitude: 37.7749, longitude: -122.4194, speedMps: 0, headingDeg: 90 }, stateOrder },
    shellworldRunStarts: starts.map((permit) => ({
      regionH3: permit.region_h3, week: permit.week, runId: Buffer.from(permit.run_id, 'base64'), startedAtMs: String(Date.now())
    }))
  });
  const res = await app.inject({
    method: 'POST', url: '/internal/v1/rtse/ship-state',
    headers: { ...internalRtseHeaders, 'content-type': 'application/x-protobuf' },
    payload: Buffer.from(ShipStateReport.encode(message).finish())
  });
  assert.equal(res.statusCode, 200, res.body);
  return ShipStateReportAck.decode(res.rawPayload).status;
}

// The one claim of a run under `permit`, signed as the engine signs it.
const runClaim = (pilot, member, permit, result = {}, overrides = {}) => {
  const shellworld = {
    regionH3: permit.region_h3, week: permit.week, runId: permit.run_id, shellsCleared: 5, end: CORE_CLEARED, coreDrawWon: false,
    ...result
  };
  return signedClaim(pilot, [member], {
    planetId: 'shellworld-1', outcomeTier: 2, rewardCredits: 0, captainXp: 100, shellworld, ...overrides
  });
};

async function crewed(prefix = 'Shell') {
  const pilot = await newPilot(prefix);
  const member = await addCrew(pilot, { crewClass: 'SCIENCE', rank: 'ADEPT', wageShareBp: 800 });
  return { pilot, member };
}

describe('the contract vectors', () => {
  test('are the V2 claim bytes this service verifies, and in bounds', () => {
    const golden = goldenOf('away_team_claim_golden.json');
    for (const { name, body, signing_bytes_hex: bytes } of golden.vectors) {
      const claim = normalizeAwayTeamClaim(body);
      assert.equal(canonicalAwayTeamClaimPayload(claim).toString('hex'), bytes, name);
      assert.ok(awayTeamClaimIsAuthentic(claim, golden.key), name);
      if (claim.shellworld) assert.equal(awayTeamClaimProblem(claim), null, name);
    }
  });

  test('are the V2 manifest bytes this service signs', () => {
    const golden = goldenOf('away_crew_manifest_golden.json');
    const { body, signing_bytes_hex: bytes } = golden.vectors.find((vector) => vector.name === 'shellworld');
    const payload = canonicalCrewManifestPayload({
      issuerKeyId: body.issuer_key_id,
      pilotId: body.pilot_id,
      shipId: body.ship_id,
      crew: body.crew.map((m) => ({
        crewId: m.crew_id, classId: m.class_id, rankId: m.rank_id, quirkId: m.quirk_id, morale: m.morale, seniorityXp: m.seniority_xp, luck: m.luck
      })),
      captainLevel: body.captain_level,
      issuedAtMs: body.issued_at_ms,
      expiresAtMs: body.expires_at_ms,
      nonce: Buffer.from(body.nonce, 'base64'),
      lastClaimNonce: Buffer.from(body.last_claim_nonce, 'base64'),
      shellworldRun: {
        regionH3: body.shellworld_run.region_h3,
        week: body.shellworld_run.week,
        runId: Buffer.from(body.shellworld_run.run_id, 'base64'),
        coreClearedBefore: body.shellworld_run.core_cleared_before
      }
    });
    assert.equal(payload.toString('hex'), bytes);
    assert.ok(verify(null, payload, golden.key, Buffer.from(body.signature, 'base64')));
  });

  test('a week starts Monday 00:00 UTC', () => {
    const monday = Date.UTC(2027, 0, 4);
    assert.equal(shellworldWeek(monday), shellworldWeek(monday - 1) + 1);
    assert.equal(shellworldWeekStartMs(shellworldWeek(monday)), monday);
  });
});

describe('the run permit', () => {
  test('is repeated until the run starts, and signed only in a shellworld manifest', async () => {
    const { pilot } = await crewed();
    const fresh = await terms(pilot);
    assert.deepEqual([fresh.run_used, fresh.core_cleared_before, fresh.blueprints_held, fresh.week], [false, false, 0, shellworldWeek(Date.now())]);
    assert.equal(fresh.next_week_at_ms, shellworldWeekStartMs(fresh.week + 1));

    const ordinary = json(await call(pilot, 'POST', '/game/expeditions/crew-manifest')).manifest;
    assert.equal(ordinary.shellworld_run, undefined);

    const res = await manifestFor(pilot, REGION);
    const { manifest } = json(res);
    const permit = manifest.shellworld_run;
    assert.deepEqual([permit.region_h3, permit.week, permit.core_cleared_before], [REGION, fresh.week, false]);
    assert.equal(Buffer.from(permit.run_id, 'base64').length, 16);
    assert.equal((await permitFor(pilot)).run_id, permit.run_id);
    assert.notEqual((await permitFor(pilot, REGION_2)).run_id, permit.run_id);

    const payload = canonicalCrewManifestPayload({
      issuerKeyId: manifest.issuer_key_id,
      pilotId: manifest.pilot_id,
      shipId: manifest.ship_id,
      crew: manifest.crew.map((m) => ({
        crewId: m.crew_id, classId: m.class_id, rankId: m.rank_id, quirkId: m.quirk_id, morale: m.morale, seniorityXp: m.seniority_xp, luck: m.luck
      })),
      captainLevel: manifest.captain_level,
      issuedAtMs: manifest.issued_at_ms,
      expiresAtMs: manifest.expires_at_ms,
      nonce: Buffer.from(manifest.nonce, 'base64'),
      lastClaimNonce: Buffer.from(manifest.last_claim_nonce, 'base64'),
      shellworldRun: { regionH3: REGION, week: permit.week, runId: Buffer.from(permit.run_id, 'base64'), coreClearedBefore: false }
    });
    assert.ok(verify(null, payload, voucherPublicKey, Buffer.from(manifest.signature, 'base64')));
  });

  test('is refused once the engine reports the start; a run id this service did not issue is dropped', async () => {
    const { pilot } = await crewed();
    const permit = await permitFor(pilot);
    assert.equal(await report(pilot, [{ ...permit, run_id: randomBytes(16).toString('base64') }]), ShipStateReportStatus.SHIP_STATE_REPORT_STATUS_APPLIED);
    assert.equal((await terms(pilot)).run_used, false);

    // A start is applied even from a report whose state is superseded.
    assert.equal(await report(pilot, [permit], '999'), ShipStateReportStatus.SHIP_STATE_REPORT_STATUS_SUPERSEDED);
    assert.equal((await terms(pilot)).run_used, true);
    const res = await manifestFor(pilot, REGION);
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(json(res).code, 'shellworld_run_used');
    assert.equal((await manifestFor(pilot, REGION_2)).statusCode, 200);
  });
});

describe('settling a shellworld claim', () => {
  test('gives the first core one blueprint, then only on a won draw, never once per site', async () => {
    const { pilot, member } = await crewed();
    const claim = runClaim(pilot, member, await permitFor(pilot));
    const first = await settle(pilot, claim);
    assert.equal(first.statusCode, 200, first.body);
    const settlement = { region_h3: REGION, shells_cleared: 5, first_core: true, blueprints_awarded: 1, blueprints_held: 1 };
    assert.deepEqual(json(first).shellworld, settlement);

    const again = await settle(pilot, claim);
    assert.equal(again.statusCode, 409, again.body);
    assert.equal(json(again).code, 'away_team_claim_replayed');
    assert.deepEqual(json(again).shellworld, settlement);
    assert.equal((await terms(pilot)).blueprints_held, 1);
    // The result arrived before the start report, and uses the run all the same.
    assert.equal((await terms(pilot)).run_used, true);
    assert.equal(json(await manifestFor(pilot, REGION)).code, 'shellworld_run_used');

    // The same cells on another shellworld: a run is not held to the site.
    await app.prisma.expeditionRecord.updateMany({ where: { playerId: pilot.id }, data: { completedAt: new Date(Date.now() - 60_000) } });
    const second = await permitFor(pilot, REGION_2);
    assert.equal(second.core_cleared_before, true);
    const lost = json(await settle(pilot, runClaim(pilot, member, second)));
    assert.deepEqual([lost.shellworld.first_core, lost.shellworld.blueprints_awarded, lost.shellworld.blueprints_held], [false, 0, 1]);

    await app.prisma.expeditionRecord.updateMany({ where: { playerId: pilot.id }, data: { completedAt: new Date(Date.now() - 60_000) } });
    const third = await permitFor(pilot, REGION_3);
    const won = json(await settle(pilot, runClaim(pilot, member, third, { coreDrawWon: true })));
    assert.deepEqual([won.shellworld.first_core, won.shellworld.blueprints_awarded, won.shellworld.blueprints_held], [false, 1, 2]);
    assert.equal((await records(pilot)).length, 3);
  });

  test('gives nothing for going home, and settles a run once', async () => {
    const { pilot, member } = await crewed();
    const permit = await permitFor(pilot);
    await report(pilot, [permit]);
    const home = await settle(pilot, runClaim(pilot, member, permit, { shellsCleared: 3, end: WENT_HOME }));
    assert.equal(home.statusCode, 200, home.body);
    assert.deepEqual([json(home).shellworld.blueprints_awarded, json(home).shellworld.shells_cleared], [0, 3]);

    // A run repeated after an engine restart signs another claim for the same run_id.
    const repeat = await settle(pilot, runClaim(pilot, member, permit));
    assert.equal(repeat.statusCode, 409, repeat.body);
    assert.equal(json(repeat).code, 'away_team_claim_unsettleable');
    assert.equal((await terms(pilot)).blueprints_held, 0);
    assert.equal((await records(pilot)).length, 1);
  });

  test('refuses a run it did not issue, a result that disagrees with itself and a changed result', async () => {
    const { pilot, member } = await crewed();
    const permit = await permitFor(pilot);
    for (const claim of [
      runClaim(pilot, member, { ...permit, run_id: randomBytes(16).toString('base64') }),
      runClaim(pilot, member, { ...permit, week: permit.week - 1 }),
      runClaim(pilot, member, permit, { shellsCleared: 4 }),
      runClaim(pilot, member, permit, { shellsCleared: 2, end: WENT_HOME, coreDrawWon: true })
    ]) {
      const res = await settle(pilot, claim);
      assert.equal(res.statusCode, 409, res.body);
      assert.equal(json(res).code, 'away_team_claim_unsettleable');
    }
    assert.equal((await refusals(pilot)).length, 4);

    const signed = runClaim(pilot, member, permit, { shellsCleared: 2, end: WENT_HOME });
    const changed = await settle(pilot, { ...signed, shellworld: { ...signed.shellworld, shellsCleared: 5, end: CORE_CLEARED } });
    assert.equal(changed.statusCode, 403, changed.body);
    const { shellworld, ...stripped } = signed;
    assert.equal((await settle(pilot, stripped)).statusCode, 403);
    assert.equal((await terms(pilot)).blueprints_held, 0);
  });
});
