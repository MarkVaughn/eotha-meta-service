// The pilot identity chosen at sign up (POST /game/onboarding/pilot).

// The closed portrait tables of the client (eotha-dev-client src/portrait.ts), in its order. A saved portrait holds
// only these values; add one here when the client adds it.
export const PORTRAIT_OPTIONS = Object.freeze({
  gender: ['female', 'male', 'nonbinary'],
  bodyType: ['slim', 'average', 'athletic', 'heavy'],
  age: ['young', 'adult', 'middle', 'elder'],
  skin: ['porcelain', 'fair', 'sand', 'olive', 'tan', 'bronze', 'umber', 'ebony'],
  eyes: ['brown', 'hazel', 'green', 'blue', 'grey', 'amber'],
  hairStyle: ['bald', 'buzz', 'short', 'quiff', 'curtains', 'bob', 'long', 'ponytail', 'bun', 'mohawk', 'afro'],
  hairColor: ['black', 'espresso', 'chestnut', 'auburn', 'copper', 'blonde', 'ash', 'silver', 'white', 'teal', 'magenta', 'violet'],
  facialHair: ['none', 'stubble', 'moustache', 'goatee', 'beard'],
  accessories: ['glasses', 'visor', 'earring', 'headset', 'eyepatch', 'scar', 'implant', 'cap'],
  clothesStyle: ['jumpsuit', 'uniform', 'jacket', 'coat', 'robe', 'apron', 'armor', 'hood', 'overalls'],
  clothesColor: ['slate', 'navy', 'teal', 'olive', 'rust', 'plum', 'charcoal', 'sand']
});

export const PILOT_NAME_MIN_LENGTH = 3;
export const PILOT_NAME_MAX_LENGTH = 20;
// Letters, digits, and single spaces, apostrophes or hyphens between them.
export const PILOT_NAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9 '-]*[A-Za-z0-9])?$/;
export const PILOT_NAME_REPEATED_SEPARATOR = /([ '-])\1/;

// The placeholder handle a new account gets (src/lib/auth.js).
export const PLACEHOLDER_HANDLE_PATTERN = /^pilot-[0-9a-f]{12}$/i;
// Refused as a whole name, ignoring case, separators and leetspeak.
export const RESERVED_PILOT_NAMES = Object.freeze([
  'admin', 'moderator', 'system', 'eotha', 'firstmate', 'aegis', 'vanguard', 'syndicate', 'unknown', 'redacted', 'unregistered'
]);
// Refused anywhere in the name once separators are stripped. Only terms that ordinary names do not spell by accident.
export const PROFANE_FRAGMENTS = Object.freeze([
  'fuck', 'shit', 'cunt', 'bitch', 'nigger', 'nigga', 'faggot', 'asshole', 'arsehole', 'cocksucker', 'dickhead', 'pedophile',
  'paedophile', 'hitler'
]);
// Refused as a word of the name, or as the whole of it: these are spelled inside ordinary names (Cassius, Hancock,
// Aspen Isaacs, Andrew Horne).
export const PROFANE_WORDS = Object.freeze([
  'anal', 'anus', 'arse', 'ass', 'bastard', 'chink', 'cock', 'coon', 'cum', 'dick', 'fag', 'gook', 'kike', 'kkk', 'nazi', 'penis',
  'piss', 'porn', 'pussy', 'rape', 'rapist', 'retard', 'sex', 'slut', 'spic', 'tit', 'tits', 'twat', 'vagina', 'wank', 'wanker', 'whore'
]);
