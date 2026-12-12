import {
  PILOT_NAME_MAX_LENGTH,
  PILOT_NAME_MIN_LENGTH,
  PILOT_NAME_PATTERN,
  PILOT_NAME_REPEATED_SEPARATOR,
  PLACEHOLDER_HANDLE_PATTERN,
  PORTRAIT_OPTIONS,
  PROFANE_FRAGMENTS,
  PROFANE_WORDS,
  RESERVED_PILOT_NAMES
} from '../config/pilot.js';

const LEET = { 0: 'o', 3: 'e', 4: 'a', 5: 's', 7: 't' };

/** A name as it is stored: trimmed, with each run of whitespace one space. */
export const normalizePilotName = (name) => name.trim().replace(/\s+/g, ' ');

// The ways `text` may be read: as typed and with leetspeak digits folded to letters, a 1 being an i or an l.
const readings = (text) => {
  const lower = text.toLowerCase();
  const folded = lower.replace(/[03457]/g, (digit) => LEET[digit]);
  return [lower, folded.replaceAll('1', 'i'), folded.replaceAll('1', 'l')];
};

/** The error code a normalized name is refused with, or null. */
export function pilotNameRefusal(name) {
  if (name.length < PILOT_NAME_MIN_LENGTH || name.length > PILOT_NAME_MAX_LENGTH) return 'pilot_name_length';
  if (!PILOT_NAME_PATTERN.test(name) || PILOT_NAME_REPEATED_SEPARATOR.test(name)) return 'pilot_name_chars';
  const words = name.split(/[ '-]/);
  const whole = readings(words.join(''));
  if (PLACEHOLDER_HANDLE_PATTERN.test(name) || whole.some((text) => RESERVED_PILOT_NAMES.includes(text))) return 'pilot_name_reserved';
  // A number tacked onto a word ("Ass 99", "Ass99") does not hide it.
  const spoken = [...whole, ...words.flatMap((word) => [...readings(word), ...readings(word.replace(/\d+$/, ''))])];
  if (whole.some((text) => PROFANE_FRAGMENTS.some((term) => text.includes(term))) || spoken.some((text) => PROFANE_WORDS.includes(text))) {
    return 'pilot_name_profane';
  }
  return null;
}

/**
 * The portrait as it is saved and served: the client's PortraitAttributes without the expression, which follows the
 * scene. `portrait` has passed the route schema; `clothesColor` is accepted for `clothes.color`. Null when it names no
 * clothes color.
 */
export function frozenPortrait(portrait) {
  const { gender, bodyType, age, skin, eyes, hair, accessories, clothes, clothesColor } = portrait;
  const color = clothes?.color ?? clothesColor;
  if (!color) return null;
  return {
    gender,
    bodyType,
    age,
    skin,
    eyes,
    hair: { style: hair.style, color: hair.color, facial: hair.facial },
    accessories: PORTRAIT_OPTIONS.accessories.filter((accessory) => accessories.includes(accessory)),
    clothes: { ...(clothes?.style && { style: clothes.style }), color }
  };
}
