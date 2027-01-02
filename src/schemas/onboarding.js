import { ONBOARDING_STATUS, CAREERS, FATES, RELATIONS, STANCES } from '../config/onboarding.js';
import { PORTRAIT_OPTIONS } from '../config/pilot.js';
import { MOTIVATIONS } from '../config/pilot-quirks.js';
import { array, boolean, enumOf, errorBody, nullable, object, standardErrors, string } from './shared.js';

// Answer schemas of the onboarding routes (src/routes/game/onboarding.js; see src/schemas/shared.js for the rules). The
// onboarding view is also embedded in the sign-in answers of /auth, which refer to it as { $ref: 'OnboardingView#' }.

const RELATIVE_GENDERS = ['female', 'male', 'nonbinary'];
const RELATIVE_AGE_BRACKETS = ['young', 'prime', 'veteran'];

/** The backstory src/lib/backstory.js generateBackstory rolls, stored once with the pilot's onboarding row. */
const backstory = object({
  schemaVersion: { type: 'integer', description: 'The version of the tables the story was rolled from.' },
  relationKey: enumOf(Object.keys(RELATIONS), { description: 'How the lost relative was related to the pilot.' }),
  relativeName: { type: 'string', description: 'The relative\'s first name; never the pilot\'s own.' },
  relativeGender: enumOf(RELATIVE_GENDERS),
  relativeAgeBracket: enumOf(RELATIVE_AGE_BRACKETS),
  relativeCareer: enumOf(Object.keys(CAREERS)),
  causeOfDeath: enumOf(FATES, { description: 'The fate that decides which stances are offered.' }),
  involvedFactionId: nullable({ type: 'string', description: 'The faction the death is laid on (alpha or beta), or null.' }),
  suspectSource: nullable({
    type: 'string',
    description: 'Who is suspected when the cause of death is ILLNESS_SUSPICIOUS (alpha, beta, pirates or unknown); null otherwise.'
  }),
  factionStance: nullable({ type: 'string', description: `The stance the pilot took (${STANCES.join(', ')}); null until chosen.` }),
  traitId: { type: 'string', description: 'An id of the client\'s words for the relative\'s trait.' },
  remarkId: { type: 'string', description: 'An id of the client\'s words for the relative\'s remark.' },
  deedHookId: { type: 'string', description: 'An id of the client\'s words for the relative\'s deed.' }
}, {
  required: [
    'schemaVersion', 'relationKey', 'relativeName', 'relativeGender', 'relativeAgeBracket', 'relativeCareer', 'causeOfDeath',
    'involvedFactionId', 'suspectSource', 'factionStance', 'traitId', 'remarkId', 'deedHookId'
  ],
  description: 'The story the server rolled for the pilot. This service keeps ids; the client supplies the words.'
});

/** What src/lib/onboarding.js onboardingView returns: the answer of GET /game/onboarding and the `onboarding` of other answers. */
export const OnboardingView = {
  $id: 'OnboardingView',
  type: 'object',
  description: 'Where the pilot stands in the first-run story and starter missions.',
  properties: {
    status: enumOf(Object.values(ONBOARDING_STATUS), {
      description: 'PILOT_SETUP: the pilot is not named yet. STORY_STANCE and MOTIVATION_SELECT: the story choices. M0_INTRO to M7_ACTIVE: the starter missions. COMPLETED and SKIPPED end them; COMPLETED_LEGACY is a pilot from before the story.'
    }),
    backstory: { ...backstory, description: 'Present once the pilot is named (absent for a pilot from before the story).' },
    spawnFactionId: nullable({
      type: 'string',
      description: 'The faction (alpha, beta, gamma or independent) whose space the pilot started in. Present with backstory.'
    }),
    stanceOptions: {
      ...array(enumOf(STANCES)),
      description: 'The stances the story can be met with; present only while status is STORY_STANCE.'
    },
    offeredMotivations: {
      ...array(enumOf(MOTIVATIONS)),
      description: 'The three motivations to choose from; present only while status is MOTIVATION_SELECT.'
    },
    motivation: nullable({ type: 'string', description: `The motivation chosen (${MOTIVATIONS.join(', ')}); null until chosen.` }),
    pilotQuirk: nullable({
      ...object({ id: string, name: string }, { required: ['id', 'name'] }),
      description: 'The quirk the motivation rolled onto the pilot; null until chosen.'
    }),
    claimedMilestones: {
      ...array(string),
      description: 'The one-time rewards already granted (M1_XP, M2_REBATE, M3_XP, M6_CREW, M7_XP, STANCE_REP_APPLIED) and the trainee permit waiver (M1_PERMIT_WAIVER).'
    }
  },
  required: ['status', 'motivation', 'pilotQuirk', 'claimedMilestones']
};

export const schemas = [OnboardingView];

const onboardingRef = { $ref: 'OnboardingView#' };
const tokenProperty = { type: 'string', description: 'The session token re-signed with the pilot\'s new identity and ship attributes; use it from now on.' };

/** The frozen portrait (src/lib/pilot-identity.js frozenPortrait); the expression of the request is not kept. */
const portrait = nullable({
  ...object({
    gender: enumOf(PORTRAIT_OPTIONS.gender),
    bodyType: enumOf(PORTRAIT_OPTIONS.bodyType),
    age: enumOf(PORTRAIT_OPTIONS.age),
    skin: enumOf(PORTRAIT_OPTIONS.skin),
    eyes: enumOf(PORTRAIT_OPTIONS.eyes),
    hair: object({
      style: enumOf(PORTRAIT_OPTIONS.hairStyle),
      color: enumOf(PORTRAIT_OPTIONS.hairColor),
      facial: enumOf(PORTRAIT_OPTIONS.facialHair)
    }, { required: ['style', 'color', 'facial'] }),
    accessories: array(enumOf(PORTRAIT_OPTIONS.accessories)),
    clothes: object({
      style: enumOf(PORTRAIT_OPTIONS.clothesStyle, { description: 'Absent when the request named none.' }),
      color: enumOf(PORTRAIT_OPTIONS.clothesColor)
    }, { required: ['color'] }),
    species: enumOf(PORTRAIT_OPTIONS.species, { description: 'Cosmetic. Absent when none is saved; draw the pilot as human.' })
  }, { required: ['gender', 'bodyType', 'age', 'skin', 'eyes', 'hair', 'accessories', 'clothes'] }),
  description: 'The portrait saved at pilot setup; null before it, and for a pilot from before pilot setup.'
});

/** src/routes/game/onboarding.js pilotView, the start of both pilot answers. */
const pilotFields = {
  needsPilotSetup: { ...boolean, description: 'True until the pilot has been named (POST /game/onboarding/pilot).' },
  pilotName: nullable({ type: 'string', description: 'The pilot\'s in-world name; null until named. A pilot from before pilot setup is "Bob".' }),
  gender: nullable({ type: 'string', description: 'The gender preference chosen at setup (female, male or nonbinary); null before it.' }),
  portrait
};
const pilotRequired = ['needsPilotSetup', 'pilotName', 'gender', 'portrait'];

// The refusals of these routes carry the code in `error` (and a sentence in `message`), not in `code`.
const codedRefusal = (codes, description, { validated = false } = {}) => errorBody({
  error: { type: 'string', description: `The cause, one of: ${codes.join(', ')}.${validated ? ' A validation failure carries code FST_ERR_VALIDATION instead.' : ''}` }
}, { description });

export const pilotResponses = {
  200: { ...object(pilotFields, { required: pilotRequired }), description: 'The pilot\'s identity.' },
  ...standardErrors({ validated: false }),
  404: errorBody({}, { description: 'The player row does not exist (error player_not_found).' })
};

export const namePilotResponses = {
  200: {
    ...object({ ...pilotFields, onboarding: onboardingRef, token: tokenProperty }, { required: [...pilotRequired, 'onboarding', 'token'] }),
    description: 'The pilot is named; the story begins at STORY_STANCE. The token carries the pilot\'s identity.'
  },
  ...standardErrors({ validated: true }),
  400: codedRefusal(
    ['pilot_name_length', 'pilot_name_chars', 'pilot_name_reserved', 'pilot_name_profane', 'pilot_portrait_invalid'],
    'The request failed validation, or the name or the portrait is refused.',
    { validated: true }
  ),
  409: codedRefusal(['pilot_already_named'], 'The pilot already has a name; it is fixed once set.')
};

export const pilotSpeciesResponses = {
  200: {
    ...object({ ...pilotFields, token: tokenProperty }, { required: [...pilotRequired, 'token'] }),
    description: 'The portrait holds the species. The token carries it to the engine.'
  },
  ...standardErrors({ validated: true }),
  409: codedRefusal(
    ['pilot_portrait_missing', 'pilot_species_already_set'],
    'The pilot has no saved name and portrait, or already has another species.'
  )
};

export const onboardingResponses = {
  200: { ...onboardingRef, description: 'The pilot\'s onboarding.' },
  ...standardErrors({ validated: false })
};

/** What a step answers: the onboarding it leaves, the balance and a reissued token (`granted` too for advance). */
const stepAnswer = ({ granted = false } = {}) => object({
  onboarding: onboardingRef,
  ...(granted && {
    granted: nullable({
      ...object({
        crewId: { type: 'string', description: 'The id of the navigator the step brought aboard (or onto Harbor Standby).' },
        credits: { type: 'integer', description: 'Credits paid.' },
        xp: { type: 'integer', description: 'Captain experience gained.' }
      }),
      description: 'What the step granted: an empty object when it grants nothing, null when the step was already passed.'
    })
  }),
  credits: { type: 'integer', description: 'The pilot\'s balance.' },
  token: tokenProperty
}, { required: ['onboarding', ...(granted ? ['granted'] : []), 'credits', 'token'] });

export const stanceResponses = {
  200: { ...stepAnswer(), description: 'The stance is recorded; the story moves to MOTIVATION_SELECT.' },
  ...standardErrors({ validated: true }),
  400: codedRefusal(['stance_not_offered'], 'The request failed validation, or that stance is not offered for this story.', { validated: true }),
  409: codedRefusal(['onboarding_wrong_step'], 'The story is not at the stance step.')
};

export const motivationResponses = {
  200: { ...stepAnswer(), description: 'The motivation is taken; its pilot quirk is rolled and the standing the stance moves is applied. The story moves to M0_INTRO.' },
  ...standardErrors({ validated: true }),
  400: codedRefusal(['motivation_not_offered'], 'The request failed validation, or that motivation is not one of the three offered.', { validated: true }),
  409: codedRefusal(['onboarding_wrong_step'], 'The story is not at the motivation step.')
};

export const advanceResponses = {
  200: {
    ...stepAnswer({ granted: true }),
    description: 'The step is completed and its reward granted once, or it was already passed (granted null).'
  },
  ...standardErrors({ validated: true }),
  409: codedRefusal(
    ['onboarding_wrong_step', 'onboarding_step_incomplete', 'onboarding_crew_roster_full'],
    'The pilot is not at that step, what the step asks for is not on record yet, or there is no room for the navigator the step brings.'
  )
};

export const skipResponses = {
  200: { ...stepAnswer(), description: 'The rest of the story and starter missions is left (status SKIPPED); rewards already granted stay. Skipping again answers the same.' },
  ...standardErrors({ validated: false }),
  409: codedRefusal(['onboarding_wrong_step'], 'The pilot is not named yet, or the story is already over.')
};

export const playerHailsResponses = {
  200: {
    ...object({
      playerHails: { ...boolean, description: 'Whether other pilots may now hail this pilot.' },
      token: tokenProperty
    }, { required: ['playerHails', 'token'] }),
    description: 'The setting is saved; the token carries it to the engine.'
  },
  ...standardErrors({ validated: true })
};
