import fp from 'fastify-plugin';
import env from '../config/env.js';
import { loadVoucherKey } from '../lib/intel-voucher.js';

/**
 * Station Intel's one outside dependency: `fastify.intelVoucherKey`, `{ keyId, privateKey }`, this service's own voucher
 * signing key, or null when INTEL_VOUCHER_PRIVATE_KEY_FILE is unset, in which case gathering any intel is refused
 * 503 before anything is charged. The pool itself needs nothing from here: the engine builds it and the client relays each
 * signed item it wants to gather (verified against the claim key, `fastify.claimKey`).
 *
 * The same key signs the away crew manifest of an expedition start (POST /game/expeditions/crew-manifest), under its
 * own domain: the engine verifies both records against the one key ring it is provisioned with, so without the key
 * that route answers 503 too. It signs NPC settlement vouchers likewise, so a pirate ransom (POST /game/npc/ransom),
 * a merchant purchase (POST /game/npc/trade) and a merchant tip (POST /game/npc/tip) are refused 503 without it, before
 * anything is debited. It signs the guild shipyard's berth permits too (eotha-contracts 1.45.0), so without it a berth
 * payment (POST /game/dock/berth) and the permit list (GET /game/dock/berth/permits) answer
 * 503 berth_permit_key_not_configured, nothing charged.
 */
async function intelPlugin(fastify, opts) {
  const voucherKey = opts.voucherKey !== undefined ? opts.voucherKey
    : loadVoucherKey({ keyFile: env.INTEL_VOUCHER_PRIVATE_KEY_FILE, keyId: env.INTEL_VOUCHER_KEY_ID });
  if (!voucherKey) {
    fastify.log.warn('INTEL_VOUCHER_PRIVATE_KEY_FILE is not set: gathering any intel is refused 503 intel_voucher_key_not_configured, crew manifests 503 crew_manifest_key_not_configured, NPC ransoms, purchases and merchant tips (POST /game/npc/tip) 503 npc_voucher_key_not_configured and berth permits 503 berth_permit_key_not_configured.');
  }
  fastify.decorate('intelVoucherKey', voucherKey);
}

export default fp(intelPlugin);
