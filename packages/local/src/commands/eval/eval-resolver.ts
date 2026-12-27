import * as Effect from 'effect/Effect';

import { tryOwned, type EvalRunRequest } from '@tasdiq/contracts';
import {
  resolveEvalRun as resolve,
  EvalResolutionError,
  type EvalResolverOptions,
  type ResolvedEvalCaseInput,
} from '@tasdiq/core';
import type { LoadedProject } from '../../project/project-loader/index.js';
import { missingResources } from '../shared/resource-lookup.js';
import { LocalError, type LocalErrorOptions } from '../../errors/index.js';
import { assertSafeArgv } from '../shared/process-credentials.js';

/**
 * Resolves a run and maps domain failures into the local application's error contract. Hook
 * commands are checked first, so a run with a credential in one stops before anything starts.
 */
const resolveEvalRun = Effect.fn('resolveEvalRun')(function* (
  project: LoadedProject,
  request: EvalRunRequest,
  options: EvalResolverOptions,
) {
  if ('test_ids' in request) {
    const available = project.tests.map(({ id }) => id);
    const missing = request.test_ids.filter((id) => !available.includes(id));

    if (missing.length > 0) return yield* missingResources('test', missing, { available });
  }

  const hooks = Object.entries(project.project.defaults?.eval?.hooks ?? {});

  for (const [phase, { argv }] of hooks)
    yield* assertSafeArgv({ argv, owner: 'Hook', path: `/defaults/eval/hooks/${phase}/argv` });

  return yield* tryOwned(
    EvalResolutionError,
    () => resolve(project, request, options),
    (cause) => {
      const details: LocalErrorOptions = {
        cause,
      };

      if (cause.details !== undefined) {
        details.details = cause.details;
      }

      if (cause.hint !== undefined) {
        details.hint = cause.hint;
      }

      if (cause.path !== undefined) {
        details.path = cause.path;
      }

      return new LocalError(cause.code, cause.message, details);
    },
  );
});

export { resolveEvalRun, type ResolvedEvalCaseInput };
