// The session token claims that tell the engine who flies the ship (eotha-contracts "Session token claims"). Every token
// issued or reissued carries them with their current values; the engine replaces the earlier ones with these.
import { NEW_PILOT_PROTECTION_MS, ONBOARDING_OVER_STATUSES, ONBOARDING_STATUS } from '../config/onboarding.js';
import { playerCallSign } from './callsign.js';

export const PORTRAIT_KIT_VERSION = 'p1';

// The claims rebuilt on every reissue, never copied from the caller's token.
export const IDENTITY_CLAIM_KEYS = Object.freeze([
  'ship_callsign', 'hull_tier', 'pilot_name', 'pilot_gender', 'pilot_portrait', 'player_hails', 'onboarding_m7',
  'new_pilot_until_ms'
]);

/** A stored portrait (frozenPortrait) as the contracts' `PortraitAttributes`, snake_case. Never the seed. */
export const portraitClaim = ({ bodyType, age, skin, eyes, hair, accessories, clothes, species }) => ({
  kit_version: PORTRAIT_KIT_VERSION,
  body_type: bodyType,
  age,
  skin,
  eyes,
  hair_style: hair.style,
  hair_color: hair.color,
  facial_hair: hair.facial,
  accessories,
  clothes_color: clothes.color,
  ...(species && { species })
});

// When the new pilot protection ends, in Unix ms, or null: it runs while the onboarding is under way, and never past
// NEW_PILOT_PROTECTION_MS after the ship was created, which nothing the pilot does can move.
function newPilotUntilMs(onboarding, ship) {
  if (!onboarding || !ship || ONBOARDING_OVER_STATUSES.includes(onboarding.status)) return null;
  const until = ship.createdAt.getTime() + NEW_PILOT_PROTECTION_MS;
  return until > Date.now() ? until : null;
}

/**
 * `db` is the Prisma client or an open transaction. The identity claims of `playerId`, whose ship signs
 * `shipAttributes`. A claim with nothing behind it (no ship yet, an unnamed pilot, protection over) is left out.
 */
export async function identityClaims(db, playerId, shipAttributes) {
  const player = await db.player.findUnique({
    where: { id: playerId },
    select: {
      pilotName: true,
      pilotGender: true,
      pilotPortrait: true,
      playerHails: true,
      activeColorsFactionId: true,
      onboarding: { select: { status: true, m7SiteClaimedAt: true } }
    }
  });
  if (!player) return {};
  const ship = await db.spaceship.findFirst({ where: { playerId, active: true }, orderBy: { createdAt: 'asc' }, select: { registrationTail: true, createdAt: true } });
  const hullTier = shipAttributes.hull_tier;
  const callSign = playerCallSign(ship?.registrationTail, player.activeColorsFactionId, hullTier);
  const newPilotUntil = newPilotUntilMs(player.onboarding, ship);
  return {
    ...(callSign && { ship_callsign: callSign }),
    hull_tier: hullTier,
    ...(player.pilotName && { pilot_name: player.pilotName }),
    ...(player.pilotGender && { pilot_gender: player.pilotGender }),
    ...(player.pilotPortrait && { pilot_portrait: portraitClaim(player.pilotPortrait) }),
    player_hails: player.playerHails,
    onboarding_m7: player.onboarding?.status === ONBOARDING_STATUS.M7_ACTIVE && !player.onboarding.m7SiteClaimedAt,
    ...(newPilotUntil && { new_pilot_until_ms: newPilotUntil })
  };
}
