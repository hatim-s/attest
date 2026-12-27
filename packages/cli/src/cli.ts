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
  process.exit(1);
}

const { runCli } = await import('./index.js');

const output = new AbortController();

// The executable owns stdout until the process exits, including its last asynchronous write.
process.stdout.on('error', (error: Error) => {
  if ('code' in error && error.code === 'EPIPE') output.abort();
  else throw error;
});

process.exitCode = await runCli(process.argv.slice(2), { outputSignal: output.signal });
