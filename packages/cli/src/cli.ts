#!/usr/bin/env node

import { supportsRuntimeVersion } from './runtime-version.js';
import { createRequire } from 'node:module';

// SAFETY: The CLI manifest ships with engine ranges for both runtimes.
const { engines } = createRequire(import.meta.url)('../package.json') as {
  engines: { node: string; bun: string };
};

const bun = process.versions.bun;

const installed = bun ?? process.versions.node;

const range = bun === undefined ? engines.node : engines.bun;

const runtime = bun === undefined ? 'Node.js' : 'Bun';

if (!supportsRuntimeVersion(installed, range)) {
  console.error(`Attest needs ${runtime} ${range}. You have ${installed}.`);
  // Exit 1 would read as a failed evaluation.
  process.exit(4);
}

const { runCli } = await import('./index.js');

process.exitCode = await runCli(process.argv.slice(2));
