// The pilot's backstory: the loss that sent them out, the stances it can be met with and the motivations it leads to.
// Every roll is a pure function of the seed (SHA-256 of the pilot id and canonical name) and the spawn faction, and the
// result is stored once, so it never changes under a later change to these tables.
import { createHash } from 'node:crypto';
import {
  BACKSTORY_SCHEMA_VERSION, CAREERS, CAREER_MOTIVATIONS, FATES, FATE_WEIGHTS, MOTIVATION_OFFERS, RELATIONS,
  RELATIVE_GENDERS, RELATIVE_NAMES, REMARKS_PER_CAREER, STANCE_STANDING, SUSPECTS, TRAIT_COUNT
} from '../config/onboarding.js';
import { quirkIdsOf } from '../config/pilot-quirks.js';

export const canonicalPilotName = (name) => name.trim().replace(/\s+/g, ' ').toLowerCase();

export const backstorySeed = (playerId, pilotName) =>
  createHash('sha256').update(`eotha_backstory_v1|${playerId}|${canonicalPilotName(pilotName)}`).digest('hex');

// A number below `n` drawn from `seed` for the named facet, independent of the others.
const roll = (seed, facet, n) => createHash('sha256').update(`${seed}:${facet}`).digest().readUInt32BE(0) % n;

// The value of `[value, weight]` pairs a roll over their total lands on.
function pick(seed, facet, table) {
  let point = roll(seed, facet, table.reduce((sum, [, weight]) => sum + weight, 0));
  for (const [value, weight] of table) {
    if (point < weight) return value;
    point -= weight;
  }
  return table[table.length - 1][0];
}

const oneOf = (seed, facet, values) => values[roll(seed, facet, values.length)];

function careerTable({ relationKey, age, causeOfDeath, spawnFactionId }) {
  return Object.entries(CAREERS)
    .filter(([, career]) => career.fates.includes(causeOfDeath) && (!career.relations || career.relations.includes(relationKey)))
    .map(([key, career]) => {
      // A career's age bias thins it out among the young rather than ruling them out.
      let weight = !career.ages || career.ages.includes(age) ? 4 : 1;
      if (career.biased.includes(spawnFactionId)) weight *= 2;
      if (career.likely?.includes(causeOfDeath)) weight *= 2;
      return [key, weight];
    });
}

/**
 * The backstory rolled from `seed` for a pilot who started in `spawnFactionId`'s space (alpha, beta, gamma or
 * independent). The relative never shares the pilot's first name. `factionStance` is null until the player chooses.
 */
export function generateBackstory(seed, { pilotName, spawnFactionId }) {
  const relationKey = pick(seed, 'relation', Object.entries(RELATIONS).map(([key, { weight }]) => [key, weight]));
  const relation = RELATIONS[relationKey];
  const relativeAgeBracket = pick(seed, 'rel_age', relation.ages);
  const relativeGender = pick(seed, 'rel_gender', relation.genders ?? RELATIVE_GENDERS);
  const ownFirstName = canonicalPilotName(pilotName).split(' ')[0];
  const relativeName = oneOf(seed, 'rel_name', RELATIVE_NAMES.filter((name) => name.toLowerCase() !== ownFirstName));
  const causeOfDeath = pick(seed, 'fate', FATES.map((fate, i) => [fate, FATE_WEIGHTS[spawnFactionId][i]]));
  const suspectSource = causeOfDeath === 'ILLNESS_SUSPICIOUS' ? pick(seed, 'suspect', SUSPECTS) : null;
  const relativeCareer = pick(seed, 'rel_career', careerTable({ relationKey, age: relativeAgeBracket, causeOfDeath, spawnFactionId }));
  return {
    schemaVersion: BACKSTORY_SCHEMA_VERSION,
    relationKey,
    relativeName,
    relativeGender,
    relativeAgeBracket,
    relativeCareer,
    causeOfDeath,
    involvedFactionId: involvedFaction(causeOfDeath, suspectSource),
    suspectSource,
    factionStance: null,
    traitId: `trait_${roll(seed, 'trait', TRAIT_COUNT) + 1}`,
    remarkId: `remark_${relativeCareer.toLowerCase()}_${roll(seed, 'remark', REMARKS_PER_CAREER) + 1}`,
    deedHookId: `deed_${relativeCareer.toLowerCase()}`
  };
}

// The faction the death is laid on, or null.
function involvedFaction(causeOfDeath, suspectSource) {
  if (causeOfDeath === 'FACTION_ALPHA') return 'alpha';
  if (causeOfDeath === 'FACTION_BETA') return 'beta';
  return suspectSource === 'alpha' || suspectSource === 'beta' ? suspectSource : null;
}

/** The stances `backstory` can be met with. */
export function stanceOptions({ causeOfDeath, involvedFactionId }) {
  if (involvedFactionId) return ['BLAME', 'LOYAL'];
  if (causeOfDeath === 'PIRATES' || causeOfDeath === 'CIVILIAN_CASUALTY') return ['VEIL_LOYAL'];
  if (causeOfDeath === 'NATURAL_DEATH' || causeOfDeath === 'ILLNESS_ORDINARY') return ['PEACEFUL'];
  return ['SEARCHING', 'VEIL_TIPS'];
}

/** The standing changes `[factionId, delta]` of taking `stance`, losses first so a gain is capped against them. */
export function stanceStandings({ involvedFactionId }, stance) {
  const rival = involvedFactionId === 'alpha' ? 'beta' : 'alpha';
  if (stance === 'BLAME') return [[involvedFactionId, -STANCE_STANDING], [rival, STANCE_STANDING]];
  if (stance === 'LOYAL') return [[rival, -STANCE_STANDING], [involvedFactionId, STANCE_STANDING]];
  if (stance === 'VEIL_LOYAL' || stance === 'VEIL_TIPS') return [['gamma', STANCE_STANDING]];
  return [];
}

/** The three motivations offered once `backstory.factionStance` is chosen, or none before. */
export function offeredMotivations(seed, backstory) {
  const { causeOfDeath, suspectSource, factionStance, relativeCareer } = backstory;
  if (!factionStance) return [];
  const source = suspectSource === 'alpha' || suspectSource === 'beta' ? suspectSource : 'other';
  const key = causeOfDeath === 'ILLNESS_SUSPICIOUS' ? `${causeOfDeath}:${source}:${factionStance}` : `${causeOfDeath}:${factionStance}`;
  const { core, pool } = MOTIVATION_OFFERS[key];
  const favored = pool.filter((motivation) => CAREER_MOTIVATIONS[relativeCareer].includes(motivation));
  return [...core, oneOf(seed, `motivation_slot3:${factionStance}`, favored.length ? favored : pool)];
}

/** The quirk a pilot of `seed` rolls for `motivation`: one of its three, never rerolled. */
export const rollPilotQuirk = (seed, motivation) => oneOf(seed, `quirk:${motivation}`, quirkIdsOf(motivation));
