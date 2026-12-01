// Shared setup of the expedition tests: signed AwayTeamClaims, the plan's anchor away team and the routes. Import
// ./helpers.js first (it sets the environment up); this module only builds on it.
import { randomBytes, sign } from 'node:crypto';
import { addCrew, app, call, rtseKey } from './helpers.js';
import { canonicalAwayTeamClaimPayload } from '../src/lib/expedition.js';

export const MIN = 60_000;
export const SYSTEM = '8828308281fffff';
export const SITE = '8c283082e1801ff';
// Further sites, for a pilot that lands more than once: a site is settled once per pilot.
export const SITE_2 = '8c283082e1803ff';
export const SITE_3 = '8c283082e1805ff';

export const crewRow = (member) => app.prisma.crewMember.findUnique({ where: { id: member.id } });
export const records = (pilot) => app.prisma.expeditionRecord.findMany({ where: { playerId: pilot.id } });
export const refusals = (pilot) => app.prisma.expeditionRefusal.findMany({ where: { playerId: pilot.id } });
export const settle = (pilot, claim) => call(pilot, 'POST', '/game/expeditions/settle', { claim });
export const crewManifest = (pilot) => call(pilot, 'POST', '/game/expeditions/crew-manifest');

export const artifact = {
  resourceType: 'PRECURSOR_ARTIFACT',
  unitsMilli: 3000,
  grade: 4,
  purityBp: 9500,
  originSystemH3: SYSTEM,
  originFactionId: 'beta',
  customsStatus: 'DOMESTIC_OR_FREE'
};

// An AwayTeamClaim signed as the engine signs it (the bytes are the verifier's, which tests/expedition-claim.test.js
// checks against the eotha-contracts fixed vectors). `overrides` replace any field before signing; pass `signer` to
// sign with another key, or `signature` to keep a stale one.
export function signedClaim(pilot, crew, overrides = {}, signer = rtseKey) {
  const claim = {
    pilotId: pilot.id,
    systemH3: SYSTEM,
    planetId: 'planet-4a',
    siteNodeH3: SITE,
    missionId: '',
    outcomeTier: 3,
    rewardCredits: 8500,
    captainXp: 250,
    sponsorReputationDelta: 0,
    rivalReputationDelta: 0,
    crewStates: crew.map((member) => ({ crewId: member.id, moraleDelta: 0, seniorityXpEarned: 0 })),
    recoveredLots: [],
    completedAtMs: Date.now() - 1000,
    nonce: randomBytes(16).toString('base64'),
    ...overrides
  };
  const normal = {
    ...claim,
    crewStates: claim.crewStates.map((state) => ({ sufferedTrauma: false, traumaType: '', ...state })),
    recoveredLots: claim.recoveredLots
  };
  return { ...claim, signature: overrides.signature ?? sign(null, canonicalAwayTeamClaimPayload(normal), signer).toString('base64') };
}

// The hex of a claim's 16 nonce bytes: the key its result is recorded under.
export const nonceHexOf = (claim) => Buffer.from(claim.nonce, 'base64').toString('hex');

// The plan's anchor slice: an Adept Science (8 %) and a Novice Engineer (5 %), one traumatized.
export async function anchorTeam(pilot, { moraleScience = 80, moraleEngineer = 75 } = {}) {
  const science = await addCrew(pilot, { crewClass: 'SCIENCE', rank: 'ADEPT', wageShareBp: 800, morale: moraleScience, seniorityXp: 10 });
  const engineer = await addCrew(pilot, { crewClass: 'ENGINEER', rank: 'NOVICE', wageShareBp: 500, morale: moraleEngineer });
  return { science, engineer };
}
export const anchorClaim = (pilot, { science, engineer }, overrides = {}, signer = rtseKey) => signedClaim(pilot, [], {
  crewStates: [
    { crewId: science.id, moraleDelta: 8, seniorityXpEarned: 45 },
    { crewId: engineer.id, moraleDelta: -25, seniorityXpEarned: 20, sufferedTrauma: true, traumaType: 'RADIATION_BURNS' }
  ],
  recoveredLots: [artifact],
  ...overrides
}, signer);
