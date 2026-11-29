#!/usr/bin/env node
// Generates the Ed25519 key pairs used for Control Plane <-> Worker Runtime job dispatch (ADR-021 §4.2).
//
// LOCAL-DEVELOPMENT KEYS ONLY (provisional, IMPLEMENTATION_PLAN.md §9). Key generation, storage,
// rotation and revocation for any real deployment are an open point of ADR-021 §7.
//
// Writes into .secrets/ (git-ignored):
//   control-plane-ed25519.pem / .pub.pem   job signing (private key: Control Plane Worker only)
//   worker-runtime-ed25519.pem / .pub.pem  result signing (private key: Worker Runtime only)
// Refuses to overwrite existing keys unless --force is given. Prints file paths only, never key material.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, '.secrets');
const force = process.argv.includes('--force');

const pairs = ['control-plane-ed25519', 'worker-runtime-ed25519'];
const files = pairs.flatMap((name) => [join(dir, `${name}.pem`), join(dir, `${name}.pub.pem`)]);

const existing = files.filter((f) => existsSync(f));
if (existing.length > 0 && !force) {
  console.error('Refusing to overwrite existing dispatch keys (use --force to replace them):');
  for (const f of existing) console.error(`  ${relative(root, f)}`);
  process.exit(1);
}

mkdirSync(dir, { recursive: true, mode: 0o700 });
for (const name of pairs) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(join(dir, `${name}.pem`), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(join(dir, `${name}.pub.pem`), publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o644 });
}

console.log('Generated LOCAL-DEVELOPMENT dispatch keys (provisional; key management is open in ADR-021):');
for (const f of files) console.log(`  ${relative(root, f)}`);
