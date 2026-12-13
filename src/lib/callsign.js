// Ship call signs, `<FACTION>-<CLASS><KIND>-<TAIL>` (eotha-contracts callsigns, vendored in ./contracts/callsigns.js).
// This service owns the player ship's tail (Spaceship.registrationTail); the prefix follows the colors the pilot flies and
// the class the hull tier, so only the tail is stored.
import { randomInt } from 'node:crypto';
import { PROFANE_FRAGMENTS, PROFANE_WORDS } from '../config/pilot.js';
import { CALL_SIGN_TAIL_ALPHABET, CALL_SIGN_TAIL_LENGTH, formatCallSign, isCallSignTail } from './contracts/callsigns.js';

// The digits read as letters when a tail is checked for a word it spells.
const LEET = Object.freeze({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't' });
const BLOCKED_WORDS = Object.freeze([
  ...[...PROFANE_WORDS, ...PROFANE_FRAGMENTS].filter((word) => word.length <= CALL_SIGN_TAIL_LENGTH), 'dik', 'fuk', 'nig', 'tit'
]);
const BLOCKED_NUMBERS = Object.freeze(['1488']);
const TAIL_ATTEMPTS = 32;

/** Whether `tail` is a tail the contracts accept that spells nothing offensive. */
export function isCleanTail(tail) {
  if (!isCallSignTail(tail) || BLOCKED_NUMBERS.some((number) => tail.includes(number))) return false;
  const read = tail.toLowerCase().replace(/[013457]/g, (digit) => LEET[digit]);
  return !BLOCKED_WORDS.some((word) => read.includes(word));
}

/** A random clean tail; `pick(n)` returns an integer in [0, n). */
export function randomTail(pick = randomInt) {
  for (;;) {
    const tail = Array.from({ length: CALL_SIGN_TAIL_LENGTH }, () => CALL_SIGN_TAIL_ALPHABET[pick(CALL_SIGN_TAIL_ALPHABET.length)]).join('');
    if (isCleanTail(tail)) return tail;
  }
}

/**
 * Inside transaction `tx`: a tail no ship flies. Assignments are serialised by a lock held until the transaction ends, so
 * two new ships cannot take the same one (a unique violation would abort the whole transaction).
 */
export async function claimRegistrationTail(tx, draw = randomTail) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('spaceship_registration_tail'))`;
  for (let attempt = 0; attempt < TAIL_ATTEMPTS; attempt += 1) {
    const tail = draw();
    if (!await tx.spaceship.findUnique({ where: { registrationTail: tail }, select: { id: true } })) return tail;
  }
  throw new Error('no free call sign tail');
}

/**
 * The call sign of a player ship with the tail `tail`, flying `factionId`'s colors (null or undefined for none) with a
 * hull of `hullTier`, or null when the ship has no tail: none is ever made up.
 */
export const playerCallSign = (tail, factionId, hullTier) =>
  tail ? formatCallSign({ faction: factionId ?? 'independent', hullTier, kind: 'player', tail }) : null;
