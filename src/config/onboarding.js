// The onboarding story and starter missions: the tables a pilot's backstory is rolled from (src/lib/backstory.js) and the
// steps and one-time rewards that follow (src/lib/onboarding.js). The words are the client's; this service keeps ids.

export const BACKSTORY_SCHEMA_VERSION = 1;

export const ONBOARDING_STATUS = Object.freeze({
  PILOT_SETUP: 'PILOT_SETUP',
  STORY_STANCE: 'STORY_STANCE',
  MOTIVATION_SELECT: 'MOTIVATION_SELECT',
  M0_INTRO: 'M0_INTRO',
  M1_ACTIVE: 'M1_ACTIVE',
  M2_ACTIVE: 'M2_ACTIVE',
  M3_ACTIVE: 'M3_ACTIVE',
  M4_ACTIVE: 'M4_ACTIVE',
  M5_ACTIVE: 'M5_ACTIVE',
  M6_ACTIVE: 'M6_ACTIVE',
  M7_ACTIVE: 'M7_ACTIVE',
  COMPLETED: 'COMPLETED',
  SKIPPED: 'SKIPPED',
  COMPLETED_LEGACY: 'COMPLETED_LEGACY'
});

// Statuses in which the onboarding is over.
export const ONBOARDING_OVER_STATUSES = Object.freeze(['COMPLETED', 'SKIPPED', 'COMPLETED_LEGACY']);

// How long after its ship is created a pilot still in the onboarding is protected from pirates and distress calls
// (the token claim new_pilot_until_ms).
export const NEW_PILOT_PROTECTION_MS = 60 * 60 * 1000;

// The steps POST /game/onboarding/advance completes, in order: finishing `step` (the status it is finished from) grants
// its reward, once, and moves the pilot to `next`.
export const ONBOARDING_STEPS = Object.freeze({
  M0: { status: 'M0_INTRO', next: 'M1_ACTIVE', reward: {} },
  M1: { status: 'M1_ACTIVE', next: 'M2_ACTIVE', reward: { xp: 75, claim: 'M1_XP' } },
  M2: { status: 'M2_ACTIVE', next: 'M3_ACTIVE', reward: { xp: 75, credits: 300, claim: 'M2_REBATE' } },
  M3: { status: 'M3_ACTIVE', next: 'M4_ACTIVE', reward: { xp: 50, claim: 'M3_XP' } },
  M4: { status: 'M4_ACTIVE', next: 'M5_ACTIVE', reward: {} },
  M5: { status: 'M5_ACTIVE', next: 'M6_ACTIVE', reward: {} },
  M6: { status: 'M6_ACTIVE', next: 'M7_ACTIVE', reward: { navigator: true, claim: 'M6_CREW' } },
  M7: { status: 'M7_ACTIVE', next: 'COMPLETED', reward: { xp: 75, claim: 'M7_XP' } }
});

// Statuses a pilot may still skip the rest from.
export const SKIPPABLE_STATUSES = Object.freeze([
  'STORY_STANCE', 'MOTIVATION_SELECT', ...Object.values(ONBOARDING_STEPS).map((step) => step.status)
]);

export const M1_PERMIT_CLAIM = 'M1_PERMIT_WAIVER';
export const STANCE_REP_CLAIM = 'STANCE_REP_APPLIED';
// What M1 asks the pilot to mine: any of these, added together.
export const M1_ORE_TYPES = Object.freeze(['FERRITE', 'REGOLITH_IRON']);
export const M1_ORE_UNITS_MILLI = 15_000;
// What M3 asks the pilot to fit.
export const M3_HULL_TIER = 2;

// Weights out of 100.
export const RELATIONS = Object.freeze({
  older_sibling: { weight: 20, ages: [['young', 35], ['prime', 65]] },
  parent: { weight: 20, ages: [['prime', 45], ['veteran', 55]] },
  aunt_uncle: { weight: 15, ages: [['prime', 45], ['veteran', 55]], genders: [['female', 50], ['male', 50]] },
  cousin: { weight: 15, ages: [['young', 60], ['prime', 40]] },
  childhood_friend: { weight: 15, ages: [['young', 100]] },
  mentor: { weight: 15, ages: [['prime', 45], ['veteran', 55]] }
});
export const RELATIVE_GENDERS = Object.freeze([['female', 45], ['male', 45], ['nonbinary', 10]]);
export const RELATIVE_NAMES = Object.freeze([
  'Renna', 'Oskar', 'Perrin', 'Talia', 'Corin', 'Mira', 'Dax', 'Seren', 'Joss', 'Ilya', 'Nadia', 'Teodor',
  'Vesna', 'Rook', 'Anselm', 'Yara', 'Leda', 'Bram', 'Sunniva', 'Kito', 'Odalys', 'Piers', 'Zofia', 'Halden',
  'Imara', 'Kaelen', 'Orin', 'Juno', 'Lio', 'Maren', 'Tavi', 'Sable', 'Ansel', 'Brix', 'Cael', 'Delphine',
  'Emrys', 'Fenna', 'Garrick', 'Hollis', 'Isaura', 'Jarek', 'Katya', 'Lorcan', 'Noor', 'Quill', 'Rhea', 'Soren'
]);

export const FATES = Object.freeze([
  'FACTION_ALPHA', 'FACTION_BETA', 'PIRATES', 'CIVILIAN_CASUALTY', 'NATURAL_DEATH', 'MISSING_LOST', 'ILLNESS_ORDINARY',
  'ILLNESS_SUSPICIOUS'
]);
// Percent by spawn faction, in FATES order.
export const FATE_WEIGHTS = Object.freeze({
  alpha: [25, 30, 10, 5, 8, 8, 7, 7],
  beta: [30, 25, 10, 5, 8, 8, 7, 7],
  gamma: [18, 18, 20, 8, 8, 12, 6, 10],
  independent: [14, 14, 24, 10, 8, 12, 9, 9]
});
export const SUSPECTS = Object.freeze([['alpha', 30], ['beta', 30], ['pirates', 20], ['unknown', 20]]);

const exceptFates = (...excluded) => FATES.filter((fate) => !excluded.includes(fate));

// A career fits a relative only if it allows the relation, the age and the fate; its weight then doubles in a spawn
// faction it is `biased` to and for a `likely` fate. A pilot lost without trace flew for a living.
export const CAREERS = Object.freeze({
  PILOT: { fates: FATES, biased: ['alpha', 'gamma'] },
  SCOUT: { fates: FATES, biased: ['beta', 'gamma', 'independent'], likely: ['MISSING_LOST'] },
  MINER: { fates: exceptFates('CIVILIAN_CASUALTY'), biased: ['beta', 'independent'] },
  TRADER: { fates: exceptFates('MISSING_LOST'), biased: ['gamma', 'beta', 'independent'] },
  RIGGER: { fates: exceptFates('MISSING_LOST', 'PIRATES'), biased: ['alpha', 'beta', 'independent'] },
  ENGINEER: {
    fates: exceptFates('MISSING_LOST'),
    ages: ['prime', 'veteran'],
    biased: ['alpha', 'gamma'],
    likely: ['NATURAL_DEATH', 'ILLNESS_ORDINARY', 'ILLNESS_SUSPICIOUS', 'CIVILIAN_CASUALTY']
  },
  MEDIC: {
    fates: exceptFates('MISSING_LOST'),
    relations: ['older_sibling', 'parent', 'aunt_uncle', 'cousin', 'childhood_friend'],
    biased: ['alpha', 'independent'],
    likely: ['ILLNESS_ORDINARY', 'ILLNESS_SUSPICIOUS', 'CIVILIAN_CASUALTY', 'NATURAL_DEATH']
  },
  DISPATCHER: {
    fates: exceptFates('MISSING_LOST', 'PIRATES'),
    relations: ['parent', 'aunt_uncle', 'mentor'],
    ages: ['prime', 'veteran'],
    biased: ['alpha'],
    likely: ['ILLNESS_SUSPICIOUS', 'FACTION_ALPHA', 'FACTION_BETA', 'NATURAL_DEATH']
  }
});

export const TRAIT_COUNT = 10;
export const REMARKS_PER_CAREER = 2;

// A stance and the standing it moves. `involved` is the faction the death is laid on, `rival` the other of alpha and beta.
export const STANCE_STANDING = 50;
export const STANCES = Object.freeze(['BLAME', 'LOYAL', 'VEIL_LOYAL', 'PEACEFUL', 'SEARCHING', 'VEIL_TIPS']);

// The motivations offered for a fate and stance: two fixed, and a third picked from `pool`.
const offer = (first, second, pool) => Object.freeze({ core: [first, second], pool });
export const MOTIVATION_OFFERS = Object.freeze({
  'FACTION_ALPHA:BLAME': offer('REVENGE', 'FREEDOM', ['DEBT', 'WEALTH', 'POWER']),
  'FACTION_ALPHA:LOYAL': offer('LEGACY', 'COMMUNITY', ['POWER', 'EXPLORATION', 'DEBT']),
  'FACTION_BETA:BLAME': offer('REVENGE', 'POWER', ['COMMUNITY', 'DEBT', 'FREEDOM']),
  'FACTION_BETA:LOYAL': offer('WEALTH', 'EXPLORATION', ['LEGACY', 'COMMUNITY', 'FREEDOM']),
  'PIRATES:VEIL_LOYAL': offer('REVENGE', 'FREEDOM', ['WEALTH', 'POWER', 'DEBT']),
  'CIVILIAN_CASUALTY:VEIL_LOYAL': offer('COMMUNITY', 'EXPLORATION', ['LEGACY', 'DEBT', 'FREEDOM']),
  'NATURAL_DEATH:PEACEFUL': offer('LEGACY', 'COMMUNITY', ['WEALTH', 'EXPLORATION', 'DEBT']),
  'MISSING_LOST:SEARCHING': offer('EXPLORATION', 'LEGACY', ['COMMUNITY', 'WEALTH', 'DEBT']),
  'MISSING_LOST:VEIL_TIPS': offer('EXPLORATION', 'FREEDOM', ['REVENGE', 'WEALTH', 'DEBT']),
  'ILLNESS_ORDINARY:PEACEFUL': offer('COMMUNITY', 'DEBT', ['LEGACY', 'EXPLORATION', 'WEALTH']),
  'ILLNESS_SUSPICIOUS:alpha:BLAME': offer('REVENGE', 'COMMUNITY', ['FREEDOM', 'POWER', 'DEBT']),
  'ILLNESS_SUSPICIOUS:alpha:LOYAL': offer('COMMUNITY', 'LEGACY', ['POWER', 'REVENGE', 'DEBT']),
  'ILLNESS_SUSPICIOUS:beta:BLAME': offer('REVENGE', 'POWER', ['COMMUNITY', 'DEBT', 'FREEDOM']),
  'ILLNESS_SUSPICIOUS:beta:LOYAL': offer('COMMUNITY', 'WEALTH', ['LEGACY', 'REVENGE', 'EXPLORATION']),
  'ILLNESS_SUSPICIOUS:other:SEARCHING': offer('REVENGE', 'EXPLORATION', ['COMMUNITY', 'POWER', 'DEBT']),
  'ILLNESS_SUSPICIOUS:other:VEIL_TIPS': offer('REVENGE', 'FREEDOM', ['COMMUNITY', 'WEALTH', 'DEBT'])
});

// The motivations a career leans to, when the pool offers one.
export const CAREER_MOTIVATIONS = Object.freeze({
  PILOT: ['EXPLORATION', 'FREEDOM'],
  SCOUT: ['EXPLORATION', 'FREEDOM'],
  MINER: ['WEALTH', 'DEBT'],
  TRADER: ['WEALTH', 'DEBT'],
  MEDIC: ['COMMUNITY', 'LEGACY'],
  RIGGER: ['COMMUNITY', 'LEGACY'],
  DISPATCHER: ['COMMUNITY', 'LEGACY'],
  ENGINEER: ['LEGACY', 'POWER', 'DEBT']
});
