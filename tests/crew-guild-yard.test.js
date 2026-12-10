import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { app, buyBerth, call, closeApp, dockedReceipt, json, newPilot, setCredits, pinCrewBoard } from './helpers.js';
import { DockableKind, Wealth } from '../src/lib/contracts/penalty/eotha/common/v1/sector.js';
import {
  CREW_BOARD_OFFER_COUNT,
  CREW_BOARD_PROFILE,
  CREW_CLASS_IDS,
  GUILD_YARD_CLASS_WEIGHTS,
  GUILD_YARD_HUB_CLASS_WEIGHTS,
  GUILD_YARD_HUB_RANK_WEIGHTS,
  GUILD_YARD_SPECIALIST_CLASSES,
  GUILD_YARD_SPECIALIST_RANK_WEIGHTS,
  HUB_RANK_WEIGHTS,
  HUB_SLOT_INDEX,
  STANDARD_RANK_WEIGHTS
} from '../src/config/crew.js';
import { candidateSeed, crewBoardProfile, generateCandidate, generateCrewBoard } from '../src/lib/crew-generator.js';

const BOARD_NOW = pinCrewBoard();

before(async () => { await app.ready(); });
after(closeApp);

const { STANDARD, GUILD_YARD } = CREW_BOARD_PROFILE;
const SHIPYARD = DockableKind.DOCKABLE_KIND_SHIPYARD;
const stationAt = (i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
const total = (table) => table.reduce((sum, [, weight]) => sum + weight, 0);
const isSpecialist = (candidate) => GUILD_YARD_SPECIALIST_CLASSES.includes(candidate.crewClass);
const isMasterSpecialist = (candidate) => isSpecialist(candidate) && candidate.rank === 'MASTER';

// Every board of stations 0..STATIONS-1 over windows 0..WINDOWS-1 of the given kind: 4000 boards, the same on every run.
const STATIONS = 1000;
const WINDOWS = 4;
function boards(profile) {
  const out = [];
  for (let i = 0; i < STATIONS; i++) {
    for (let w = 0; w < WINDOWS; w++) {
      out.push(Array.from({ length: CREW_BOARD_OFFER_COUNT }, (_, slot) => generateCandidate(stationAt(i), w, slot, '', profile)));
    }
  }
  return out;
}
const share = (items, pred) => items.filter(pred).length / items.length;

describe('the guild shipyard board profile', () => {
  test('the odds tables are whole and lean to Engineers and Gunners', () => {
    assert.deepEqual([...GUILD_YARD_SPECIALIST_CLASSES], ['ENGINEER', 'GUNNER']);
    for (const table of [GUILD_YARD_CLASS_WEIGHTS, GUILD_YARD_SPECIALIST_RANK_WEIGHTS, GUILD_YARD_HUB_CLASS_WEIGHTS, GUILD_YARD_HUB_RANK_WEIGHTS]) {
      assert.equal(total(table), 1000);
    }
    assert.deepEqual(GUILD_YARD_CLASS_WEIGHTS.map(([id]) => id), [...CREW_CLASS_IDS]);
    for (const [id, weight] of GUILD_YARD_CLASS_WEIGHTS) assert.equal(weight, GUILD_YARD_SPECIALIST_CLASSES.includes(id) ? 230 : 60, id);
    assert.deepEqual(GUILD_YARD_SPECIALIST_RANK_WEIGHTS.map((row) => [...row]), [['NOVICE', 300], ['ADEPT', 400], ['MASTER', 300]]);
    assert.deepEqual(GUILD_YARD_HUB_CLASS_WEIGHTS.map((row) => [...row]), [['ENGINEER', 500], ['GUNNER', 500]]);
    assert.deepEqual(GUILD_YARD_HUB_RANK_WEIGHTS.map((row) => [...row]), [['ADEPT', 400], ['MASTER', 600]]);
  });

  test('only a receipt that signs SHIPYARD gets the guild board', () => {
    assert.equal(crewBoardProfile({ dockableKind: SHIPYARD }), GUILD_YARD);
    for (const kind of [DockableKind.DOCKABLE_KIND_UNSPECIFIED, DockableKind.DOCKABLE_KIND_RESEARCH, DockableKind.DOCKABLE_KIND_MINING,
      DockableKind.DOCKABLE_KIND_TRADING, DockableKind.DOCKABLE_KIND_COLONY, 99, undefined]) {
      assert.equal(crewBoardProfile({ dockableKind: kind }), STANDARD, String(kind));
    }
    assert.equal(crewBoardProfile(undefined), STANDARD);
  });

  test('the standard board is unchanged: the class is still the uniform draw of the seed', () => {
    const uniformClass = (seed) => CREW_CLASS_IDS[createHash('sha256').update(seed).update('class').digest().readUInt32BE(0) % CREW_CLASS_IDS.length];
    for (let i = 0; i < 200; i++) {
      for (let slot = 0; slot < CREW_BOARD_OFFER_COUNT; slot++) {
        const candidate = generateCandidate(stationAt(i), 5, slot);
        assert.deepEqual(generateCandidate(stationAt(i), 5, slot, '', STANDARD), candidate);
        assert.deepEqual(generateCandidate(stationAt(i), 5, slot, '', 'SOMETHING_ELSE'), candidate);
        assert.equal(candidate.crewClass, uniformClass(candidateSeed(stationAt(i), 5, slot)));
      }
    }
    assert.deepEqual(generateCrewBoard(stationAt(3), 1_000_000, 'alpha', STANDARD), generateCrewBoard(stationAt(3), 1_000_000, 'alpha'));
    for (const table of [STANDARD_RANK_WEIGHTS, HUB_RANK_WEIGHTS]) assert.equal(total(table), 1000);
  });

  test('a guild candidate keeps everything but its class and rank', () => {
    for (let i = 0; i < 100; i++) {
      for (let slot = 0; slot < CREW_BOARD_OFFER_COUNT; slot++) {
        const { crewClass: _c, rank: _r, ...standard } = generateCandidate(stationAt(i), 9, slot, 'beta');
        const { crewClass, rank, ...guild } = generateCandidate(stationAt(i), 9, slot, 'beta', GUILD_YARD);
        assert.deepEqual(guild, standard);
        assert.ok(CREW_CLASS_IDS.includes(crewClass));
        assert.ok(['NOVICE', 'ADEPT', 'MASTER'].includes(rank));
      }
    }
  });

  test('over 4000 boards a guild board shows about one Master Engineer or Gunner, a standard one about 0.07', () => {
    const guild = boards(GUILD_YARD);
    const standardSlots = guild.flatMap((board) => board.filter((c) => c.slotIndex !== HUB_SLOT_INDEX));
    const hubs = guild.map((board) => board[HUB_SLOT_INDEX]);

    // Standard slots: Engineers and Gunners about 46 %, and 30 % of those Masters; other classes keep 5 % Masters.
    assert.ok(Math.abs(share(standardSlots, isSpecialist) - 0.46) < 0.02, String(share(standardSlots, isSpecialist)));
    const specialists = standardSlots.filter(isSpecialist);
    assert.ok(Math.abs(share(specialists, (c) => c.rank === 'MASTER') - 0.30) < 0.03);
    assert.ok(Math.abs(share(specialists, (c) => c.rank === 'NOVICE') - 0.30) < 0.03);
    const others = standardSlots.filter((c) => !isSpecialist(c));
    assert.ok(Math.abs(share(others, (c) => c.rank === 'MASTER') - 0.05) < 0.02);
    for (const id of CREW_CLASS_IDS) assert.ok(standardSlots.some((c) => c.crewClass === id), id);

    // The hub specialist: always an Engineer or a Gunner, never a Novice, a Master about 60 % of the time.
    assert.ok(hubs.every(isSpecialist));
    assert.ok(hubs.every((c) => c.rank !== 'NOVICE'));
    assert.ok(Math.abs(share(hubs, (c) => c.rank === 'MASTER') - 0.60) < 0.04);
    assert.ok(Math.abs(share(hubs, (c) => c.crewClass === 'ENGINEER') - 0.50) < 0.04);

    const perBoard = (all) => all.reduce((sum, board) => sum + board.filter(isMasterSpecialist).length, 0) / all.length;
    const guildMean = perBoard(guild);
    const standardMean = perBoard(boards(STANDARD));
    assert.ok(Math.abs(guildMean - 1.0) < 0.06, `guild ${guildMean}`);
    assert.ok(Math.abs(standardMean - 0.07) < 0.02, `standard ${standardMean}`);
    assert.ok(guildMean > 10 * standardMean);
  });
});

describe('the guild shipyard hiring board', () => {
  const yardReceipt = (pilot, overrides = {}) => dockedReceipt(pilot, { dockableKind: SHIPYARD, wealth: Wealth.WEALTH_THRIVING, ...overrides });

  test('the yard offers its guild board and hires the guild candidate the receipt names', async () => {
    // A yard whose guild hub specialist differs from the standard draw of the same seed, so the hire shows which it used.
    const nowMs = Date.now();
    let stationId;
    for (let i = 0; !stationId; i++) {
      const guildHub = generateCrewBoard(stationAt(i), nowMs, '', GUILD_YARD).candidates[HUB_SLOT_INDEX];
      const standardHub = generateCrewBoard(stationAt(i), nowMs).candidates[HUB_SLOT_INDEX];
      if (guildHub.crewClass !== standardHub.crewClass || guildHub.rank !== standardHub.rank) stationId = stationAt(i);
    }
    const pilot = await newPilot('GuildBoard');
    await setCredits(pilot, 50_000);
    // The berth is bought when hailing the yard, before docking.
    assert.equal((await buyBerth(pilot, stationId)).statusCode, 200);
    const receipt = yardReceipt(pilot, { dockedEntityId: stationId });

    const res = await call(pilot, 'POST', '/game/crew/board', { dockedReceipt: receipt });
    assert.equal(res.statusCode, 200, res.body);
    const shown = json(res).candidates;
    const expected = generateCrewBoard(stationId, BOARD_NOW, '', GUILD_YARD);
    assert.deepEqual(shown.map((c) => [c.candidateId, c.crewClass, c.rank]), expected.candidates.map((c) => [c.candidateId, c.crewClass, c.rank]));
    assert.ok(GUILD_YARD_SPECIALIST_CLASSES.includes(shown[HUB_SLOT_INDEX].crewClass));

    const hub = expected.candidates[HUB_SLOT_INDEX];
    const hired = await call(pilot, 'POST', '/game/crew/hire', { candidateId: hub.candidateId, dockedReceipt: receipt });
    assert.equal(hired.statusCode, 200, hired.body);
    const member = await app.prisma.crewMember.findFirst({ where: { playerId: pilot.id, sourceCandidateId: hub.candidateId } });
    assert.deepEqual([member.crewClass, member.rank], [hub.crewClass, hub.rank]);
  });

  test('any other dock offers the standard board', async () => {
    const pilot = await newPilot('StandardBoard');
    const receipt = dockedReceipt(pilot, { dockedEntityId: stationAt(7) });
    const res = await call(pilot, 'POST', '/game/crew/board', { dockedReceipt: receipt });
    assert.equal(res.statusCode, 200, res.body);
    const expected = generateCrewBoard(stationAt(7), BOARD_NOW);
    assert.deepEqual(json(res).candidates.map((c) => [c.candidateId, c.crewClass, c.rank]), expected.candidates.map((c) => [c.candidateId, c.crewClass, c.rank]));
  });
});
