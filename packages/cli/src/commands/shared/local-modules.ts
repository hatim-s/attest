import * as Effect from 'effect/Effect';

/*
 * Lazy loaders for the local application adapters. Registration files import these instead of
 * the adapters, so building the command tree for `--help` or `--version` loads none of the
 * store, runtime, executor or dashboard code. Each loader imports its adapter when a command
 * program yields it; Node caches the module after the first load.
 *
 * A failed import means a broken install rather than a command failure, so it is a defect.
 */

const localAgent = Effect.promise(() => import('@attest/local/agent'));

const localCloud = Effect.promise(() => import('@attest/local/cloud'));

const localEval = Effect.promise(() => import('@attest/local/eval'));

const localMetric = Effect.promise(() => import('@attest/local/metric'));

const localProject = Effect.promise(() => import('@attest/local/project'));

const localRegistry = Effect.promise(() => import('@attest/local/registry'));

const localRuns = Effect.promise(() => import('@attest/local/runs'));

const localTest = Effect.promise(() => import('@attest/local/test'));

export {
  localAgent,
  localCloud,
  localEval,
  localMetric,
  localProject,
  localRegistry,
  localRuns,
  localTest,
};
