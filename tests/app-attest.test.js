// The App Attest verification itself: Apple's published attestation vector, and assertions from a fake device. No database.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyAssertion, verifyAttestation } from '../src/lib/attestation/app-attest.js';
import { decodeCbor } from '../src/lib/attestation/cbor.js';
import { cbor, fakeIphone, sha256 } from './fake-iphone.js';

const vector = JSON.parse(readFileSync(new URL('./fixtures/apple/app-attest-attestation.json', import.meta.url), 'utf8'));
const input = (patch = {}) => ({
  attestation: Buffer.from(vector.attestation, 'base64'),
  keyId: Buffer.from(vector.keyId, 'base64'),
  clientDataHash: Buffer.from(vector.clientData),
  appId: vector.appId,
  environment: vector.environment,
  now: new Date(vector.validAt),
  ...patch
});

describe('Apple\'s attestation vector', () => {
  test('verifies against Apple\'s root and yields the key the identifier names', () => {
    const { publicKey } = verifyAttestation(input());
    // The uncompressed point is the last 65 bytes of the SPKI.
    assert.equal(sha256(publicKey.subarray(-65)).toString('base64'), vector.keyId);
  });

  test('is refused for anything it was not made for', () => {
    const refusals = [
      [{ clientDataHash: Buffer.from('another_server_challenge') }, /nonce mismatch/],
      [{ appId: '1234567890.com.example.other' }, /another app/],
      [{ environment: 'development' }, /another environment/],
      [{ keyId: sha256('another key') }, /key id/],
      [{ now: new Date('2026-04-24T00:00:00Z') }, /out of date/],
      [{ now: new Date('2026-04-19T00:00:00Z') }, /out of date/],
      [{ roots: [fakeIphone({ appId: vector.appId }).root] }, /trusted root/]
    ];
    for (const [patch, reason] of refusals) assert.throws(() => verifyAttestation(input(patch)), reason);
  });

  test('is refused once a byte of the signed data changes', () => {
    const tampered = Buffer.from(vector.attestation, 'base64');
    // The last bytes are the authenticator data's extensions.
    tampered[tampered.length - 1] ^= 1;
    assert.throws(() => verifyAttestation(input({ attestation: tampered })), /nonce mismatch/);
  });
});

describe('attestations from a fake device', () => {
  const appId = 'ABCDE12345.com.eotha.test';
  const device = fakeIphone({ appId });
  const attest = (options, patch = {}) => {
    const key = device.newKey();
    return () => verifyAttestation({
      attestation: Buffer.from(key.attest('challenge', options), 'base64'),
      keyId: Buffer.from(key.keyId, 'base64'),
      clientDataHash: sha256('challenge'),
      appId,
      environment: 'production',
      roots: [device.root],
      ...patch
    });
  };

  test('an honest one passes, and one that claims a used counter, another environment or an invalid category does not', () => {
    assert.ok(attest()().publicKey);
    assert.ok(attest({ category: 2 })().publicKey);
    assert.ok(attest({ env: 'development' }, { environment: 'development' })().publicKey);
    assert.throws(attest({ counter: 1 }), /counter is not zero/);
    assert.throws(attest({ env: 'development' }), /another environment/);
    assert.throws(attest({ category: 0 }), /validation category/);
  });
});

describe('assertions', () => {
  const appId = 'ABCDE12345.com.eotha.test';
  const key = fakeIphone({ appId }).newKey();
  const verify = (assertion, patch = {}) => () => verifyAssertion({
    assertion: Buffer.from(assertion, 'base64'),
    clientDataHash: sha256('challenge'),
    publicKey: key.publicKey,
    appId,
    counter: 4,
    ...patch
  });

  test('accepts a signature with a counter above the last one', () => {
    assert.deepEqual(verify(key.assert('challenge', 5))(), { counter: 5 });
  });

  test('refuses a counter that did not rise, other client data, another key and another app', () => {
    assert.throws(verify(key.assert('challenge', 4)), /counter did not rise/);
    assert.throws(verify(key.assert('challenge', 3)), /counter did not rise/);
    assert.throws(verify(key.assert('other challenge', 5)), /bad signature/);
    const other = fakeIphone({ appId }).newKey();
    assert.throws(verify(other.assert('challenge', 5)), /bad signature/);
    assert.throws(verify(key.assert('challenge', 5, { app: 'ABCDE12345.com.eotha.other' })), /another app/);
  });
});

describe('CBOR reader', () => {
  test('reads what App Attest objects hold', () => {
    const value = new Map([['a', [1, -7, Buffer.from('bytes'), 'text', 70_000]], [-2, new Map()]]);
    assert.deepEqual(decodeCbor(cbor(value)), value);
  });

  test('refuses truncated, trailing, oversized, indefinite, tagged, duplicated and too deeply nested input', () => {
    const bad = [
      [], [0x42, 0x00], [0x00, 0x00], [0x9a, 0xff, 0xff, 0xff, 0xff], [0x5b, 0xff, 0, 0, 0, 0, 0, 0, 0],
      [0x9f, 0xff], [0xc0, 0x00], [0xf6], [0xa2, 0x01, 0x01, 0x01, 0x02], [0xa1, 0x80, 0x00],
      [...Array(20).fill(0x81), 0x00]
    ];
    for (const bytes of bad) assert.throws(() => decodeCbor(Buffer.from(bytes)), /invalid CBOR/, bytes.join(','));
  });
});
