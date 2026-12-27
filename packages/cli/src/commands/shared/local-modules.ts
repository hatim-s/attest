import * as Effect from 'effect/Effect';

import { TasdiqCliError } from '../../errors/cli-error.js';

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
      new TasdiqCliError('internal_error', `Could not load ${entry}.`, {
        cause,
        hint: 'Reinstall Tasdiq.',
      }),
  });

const localAgent = loadLocalModule('@tasdiq/local/agent', () => import('@tasdiq/local/agent'));

const localApplication = loadLocalModule(
  '@tasdiq/local/application',
  () => import('@tasdiq/local/application'),
);

const localCloud = loadLocalModule('@tasdiq/local/cloud', () => import('@tasdiq/local/cloud'));

const localEval = loadLocalModule('@tasdiq/local/eval', () => import('@tasdiq/local/eval'));

const localMetric = loadLocalModule('@tasdiq/local/metric', () => import('@tasdiq/local/metric'));

const localProject = loadLocalModule(
  '@tasdiq/local/project',
  () => import('@tasdiq/local/project'),
);

const localRegistry = loadLocalModule(
  '@tasdiq/local/registry',
  () => import('@tasdiq/local/registry'),
);

const localRuns = loadLocalModule('@tasdiq/local/runs', () => import('@tasdiq/local/runs'));

const localTest = loadLocalModule('@tasdiq/local/test', () => import('@tasdiq/local/test'));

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
