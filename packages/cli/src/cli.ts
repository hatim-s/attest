#!/usr/bin/env node

if (process.versions.bun === undefined) {
  const { createRequire } = await import('node:module');

  // SAFETY: The CLI manifest ships with an engines.node lower bound.
  const { engines } = createRequire(import.meta.url)('../package.json') as {
    engines: { node: string };
  };

  const minimum = engines.node.slice(2);
  const installed = process.versions.node;

  if (installed.localeCompare(minimum, 'en', { numeric: true }) < 0) {
    console.error(
      `Attest needs Node.js ${minimum.replace(/\.0$/, '')} or newer. You have ${installed}.`,
    );
    process.exit(1);
  }
}

const { runCli } = await import('./index.js');

process.exitCode = await runCli(process.argv.slice(2));
