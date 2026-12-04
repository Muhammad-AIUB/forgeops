#!/usr/bin/env node
// Starts the untrusted Worker Runtime with a minimal environment and under the Node.js permission model
// (ADR-021 security assessment F-04, F-05). `npm run start -w @forgeops/worker-runtime` runs this.
// See launch-plan.mjs for exactly what the child receives and what it may read.
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLaunchPlan } from './launch-plan.mjs';

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const plan = buildLaunchPlan({ appDir, env: process.env });
const child = spawn(process.execPath, plan.args, { cwd: appDir, env: plan.env, stdio: 'inherit' });

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
