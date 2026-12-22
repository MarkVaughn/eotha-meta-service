#!/usr/bin/env node
// Writes the OpenAPI document of the meta-service to openapi/meta-service.openapi.json, or with --check fails when that
// file differs from what the code generates (CI runs --check, so a route or schema change must come with the new file).
//
//   DATABASE_URL=postgresql://... node scripts/export-openapi.js [--check]   (or: pnpm run openapi:export | openapi:check)
//
// The document is built from the real app, which connects to PostgreSQL while it loads (as it does in tests and CI),
// so DATABASE_URL must name a reachable database; nothing is read from or written to it. The app is loaded the way the
// development server is, with Sign in with Google and Apple configured, so the routes that exist only in development or
// only with a provider are described too (their descriptions say so). Throwaway keys stand in for the login keypair.
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUTPUT = fileURLToPath(new URL('../openapi/meta-service.openapi.json', import.meta.url));
const check = process.argv.includes('--check');
if (process.argv.slice(2).some((arg) => arg !== '--check')) {
  console.error('usage: node scripts/export-openapi.js [--check]');
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set: the app connects to PostgreSQL while it loads. Point it at a test database.');
  process.exit(2);
}

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const keysDir = mkdtempSync(join(tmpdir(), 'eotha-openapi-keys-'));
writeFileSync(join(keysDir, 'private.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }));
writeFileSync(join(keysDir, 'public.pem'), publicKey.export({ format: 'pem', type: 'spki' }));
Object.assign(process.env, {
  NODE_ENV: 'development',
  KEYS_DIR: keysDir,
  GOOGLE_CLIENT_ID: 'openapi-export',
  GOOGLE_CLIENT_SECRET: 'openapi-export',
  BETTER_AUTH_URL: 'http://localhost:3000',
  APPLE_BUNDLE_ID: 'openapi.export'
});
for (const name of ['INTERNAL_PORT', 'INTERNAL_HOST', 'LOGIN_PUBLIC_KEY_FILES', 'PLAY_INTEGRITY_PACKAGE_NAME', 'PLAY_INTEGRITY_CREDENTIALS_FILE',
  'APP_ATTEST_APP_ID', 'DEVICE_CHECK_TEAM_ID', 'DEVICE_CHECK_KEY_ID', 'DEVICE_CHECK_PRIVATE_KEY_FILE', 'GOOGLE_NATIVE_CLIENT_IDS']) {
  delete process.env[name];
}

const app = (await import('../src/app.js')).default;
let exitCode = 0;
try {
  await app.ready();
  const generated = `${JSON.stringify(app.swagger(), null, 2)}\n`;
  if (check) {
    let committed;
    try {
      committed = readFileSync(OUTPUT, 'utf8');
    } catch {
      committed = undefined;
    }
    if (committed !== generated) {
      const had = (committed ?? '').split('\n');
      const now = generated.split('\n');
      const line = now.findIndex((text, index) => text !== had[index]);
      console.error(`openapi/meta-service.openapi.json is out of date with the code (first difference at line ${line + 1}).`);
      console.error('Run `pnpm run openapi:export` against a test database and commit the result.');
      exitCode = 1;
    } else {
      console.log('openapi/meta-service.openapi.json matches the code.');
    }
  } else {
    writeFileSync(OUTPUT, generated);
    console.log(`Wrote ${OUTPUT}`);
  }
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  await app.close().catch(() => {});
}
process.exit(exitCode);
