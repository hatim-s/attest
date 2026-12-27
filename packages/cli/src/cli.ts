#!/usr/bin/env node

import { runCli } from './index.js';

const output = new AbortController();

// The executable owns stdout until the process exits, including its last asynchronous write.
process.stdout.on('error', (error: Error) => {
  if ('code' in error && error.code === 'EPIPE') output.abort();
  else throw error;
});

process.exitCode = await runCli(process.argv.slice(2), { outputSignal: output.signal });
