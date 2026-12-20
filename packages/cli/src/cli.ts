#!/usr/bin/env node

import * as nodeModule from 'node:module';

/*
 * V8 keeps the compiled bundle between runs, which saves about a tenth of a short command's
 * start. Node stores the cache under `os.tmpdir()/node-compile-cache` unless `NODE_COMPILE_CACHE`
 * names a directory, and `NODE_DISABLE_COMPILE_CACHE=1` turns it off. Runtimes without the API
 * skip it. Static imports would load before this line runs, so the CLI is imported after it.
 * The bundle still loads one small static chunk first: Bun hoists its module helpers (such as
 * `__require`) into a shared chunk that this entry imports, so that chunk is not cached.
 */
nodeModule.enableCompileCache?.();

const { runCli } = await import('./index.js');

process.exitCode = await runCli(process.argv.slice(2));
