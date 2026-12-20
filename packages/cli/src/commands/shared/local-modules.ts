import * as Effect from 'effect/Effect';

import { AttestCliError } from '../../errors/cli-error.js';

/*
 * Lazy loaders for the local application modules. Registration files import these instead of
 * the adapters, so building the command tree for `--help` or `--version` loads none of the
 * store, runtime, executor or dashboard code. Each loader imports its module when a command
 * program yields it; Node caches the module after the first load.
 */

/**
 * Imports one local entry. A failed import means a broken install, so it fails with a coded
 * error that names the entry and keeps Node's error, which names the missing file, as its cause.
 */
const loadLocalModule = <Module>(entry: string, load: () => Promise<Module>) =>
  Effect.tryPromise({
    try: load,
    catch: (cause) =>
      new AttestCliError('internal_error', `Could not load ${entry}.`, {
        cause,
        hint: 'Reinstall Attest.',
      }),
  });

const localAgent = loadLocalModule('@attest/local/agent', () => import('@attest/local/agent'));

const localApplication = loadLocalModule(
  '@attest/local/application',
  () => import('@attest/local/application'),
);

const localCloud = loadLocalModule('@attest/local/cloud', () => import('@attest/local/cloud'));

const localEval = loadLocalModule('@attest/local/eval', () => import('@attest/local/eval'));

const localMetric = loadLocalModule('@attest/local/metric', () => import('@attest/local/metric'));

const localProject = loadLocalModule(
  '@attest/local/project',
  () => import('@attest/local/project'),
);

const localRegistry = loadLocalModule(
  '@attest/local/registry',
  () => import('@attest/local/registry'),
);

const localRuns = loadLocalModule('@attest/local/runs', () => import('@attest/local/runs'));

const localTest = loadLocalModule('@attest/local/test', () => import('@attest/local/test'));

export {
  localAgent,
  localApplication,
  localCloud,
  localEval,
  localMetric,
  localProject,
  localRegistry,
  localRuns,
  localTest,
};
