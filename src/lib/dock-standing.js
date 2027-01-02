// What the faction governing a dock makes of a pilot at its workshop: their standing and price there, and whether
// they are served at all. Read by the upgrade route and the exotic routes, so both price and bar alike.
import { STANDING_BANDS, STANDING_DISCOUNT, blackMarketMultiplier, standingBand } from '../config/outfitting.js';
import { stationServices } from './outfitting-station.js';
import { standingsOf } from './reputation.js';

/**
 * `db` is the Prisma client or an open transaction, `receipt` a verified docked receipt. Returns `{ factionId,
 * standing, band, discount, hostileMult, barred }`. At an independent dock `factionId` is '' and `band` null. A
 * Hostile pilot is `barred` from a civilian terminal; a low-security dock serves them at its black-market multiplier.
 */
export async function dockStanding(db, playerId, receipt) {
  const factionId = receipt.controllingFactionId || '';
  const terms = { factionId, standing: 0, band: null, discount: 0, hostileMult: 1, barred: false };
  if (!factionId) return terms;
  terms.standing = (await standingsOf(db, playerId))[factionId] ?? 0;
  const colors = terms.standing > 0
    ? (await db.player.findUnique({ where: { id: playerId }, select: { activeColorsFactionId: true } }))?.activeColorsFactionId
    : null;
  terms.band = standingBand(terms.standing, { flyingColors: colors === factionId });
  terms.discount = STANDING_DISCOUNT[terms.band];
  if (terms.band === STANDING_BANDS.HOSTILE) {
    if (stationServices.isLowSecDock(receipt)) terms.hostileMult = blackMarketMultiplier(receipt.dockedEntityId);
    else terms.barred = true;
  }
  return terms;
}
