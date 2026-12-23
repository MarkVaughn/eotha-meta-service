// A stand-in for an iPhone's App Attest service: its own root and intermediate certificates (made with the openssl CLI,
// which Node cannot do), a P-256 device key, and the attestation and assertion objects a device would return. Apple
// publishes no assertion vector, so assertions are proved against this.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const sha256 = (...parts) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
};

function head(major, value) {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  const size = value < 0x100 ? 1 : value < 0x10000 ? 2 : 4;
  const out = Buffer.alloc(1 + size);
  out[0] = (major << 5) | (24 + Math.log2(size));
  out.writeUIntBE(value, 1, size);
  return out;
}

/** CBOR of integers, Buffers, strings, arrays and Maps. */
export function cbor(value) {
  if (typeof value === 'number') return value < 0 ? head(1, -1 - value) : head(0, value);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)])]);
}

const uint32 = (value) => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
};

const AAGUIDS = {
  development: Buffer.from('appattestdevelop'),
  production: Buffer.concat([Buffer.from('appattest'), Buffer.alloc(7)])
};

function certificates() {
  const dir = mkdtempSync(join(tmpdir(), 'eotha-fake-iphone-'));
  const at = (name) => join(dir, name);
  const openssl = (...args) => execFileSync('openssl', args, { stdio: 'pipe' });
  const newKey = (name) => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    writeFileSync(at(`${name}.key`), privateKey.export({ format: 'pem', type: 'pkcs8' }));
  };
  const issue = (name, issuer, extensions) => {
    openssl('req', '-new', '-key', at(`${name}.key`), '-subj', `/CN=Fake ${name}`, '-out', at(`${name}.csr`));
    writeFileSync(at(`${name}.ext`), extensions.join('\n'));
    openssl('x509', '-req', '-in', at(`${name}.csr`), '-extfile', at(`${name}.ext`), '-days', '1', '-set_serial', '1',
      ...(issuer ? ['-CA', at(`${issuer}.pem`), '-CAkey', at(`${issuer}.key`)] : ['-signkey', at(`${name}.key`)]),
      '-out', at(`${name}.pem`));
    return readFileSync(at(`${name}.pem`), 'utf8');
  };
  const authority = ['basicConstraints=critical,CA:TRUE', 'keyUsage=critical,keyCertSign'];
  newKey('root');
  newKey('intermediate');
  const root = issue('root', null, authority);
  const intermediate = issue('intermediate', 'root', authority);
  return { at, newKey, issue, root, intermediate };
}

const der = (pem) => Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64');

/**
 * An iPhone running `appId`. `root` is what a verifier must trust; `attest` and `assert` answer base64 objects over
 * SHA-256 of the challenge, as the app is told to call Apple. Overrides make the dishonest variants.
 */
export function fakeIphone({ appId, environment = 'production' }) {
  const ca = certificates();
  let serial = 0;

  return {
    root: ca.root,

    newKey() {
      const name = `device${serial += 1}`;
      ca.newKey(name);
      const privateKey = createPrivateKey(readFileSync(ca.at(`${name}.key`)));
      const { x, y } = createPublicKey(privateKey).export({ format: 'jwk' });
      const point = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
      const id = sha256(point);

      return {
        keyId: id.toString('base64'),
        publicKey: createPublicKey(privateKey).export({ format: 'der', type: 'spki' }),

        attest(challenge, { app = appId, counter = 0, env = environment, category } = {}) {
          const cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]);
          const authData = Buffer.concat([
            sha256(app), Buffer.from([0x40]), uint32(counter), AAGUIDS[env], Buffer.from([0, id.length]), id, cbor(cose),
            ...(category === undefined ? [] : [cbor(new Map([['apple_validation_category_01', Buffer.from([category, 0, 0, 0])]]))])
          ]);
          const nonce = sha256(authData, sha256(challenge));
          const leaf = ca.issue(name, 'intermediate', [
            'basicConstraints=critical,CA:FALSE',
            `1.2.840.113635.100.8.2=DER:3024a1220420${nonce.toString('hex')}`
          ]);
          return cbor(new Map([
            ['fmt', 'apple-appattest'],
            ['attStmt', new Map([['x5c', [der(leaf), der(ca.intermediate)]], ['receipt', Buffer.from('receipt')]])],
            ['authData', authData]
          ])).toString('base64');
        },

        assert(challenge, counter, { app = appId } = {}) {
          const authData = Buffer.concat([sha256(app), Buffer.from([0x40]), uint32(counter)]);
          const signature = sign('sha256', sha256(authData, sha256(challenge)), privateKey);
          return cbor(new Map([['signature', signature], ['authenticatorData', authData]])).toString('base64');
        }
      };
    }
  };
}
