import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';

import type { vercelSandboxIsolation as VercelSandboxIsolation } from '@attest/executor';
import type { CaseEnvironment, CaseEnvironmentFactory } from '@attest/executor/invoke';

import { loadExecutorAdapters } from '../../internal/executor-adapters.js';
import { anchoredCall } from '../../internal/open-anchored.js';
import { resolveContainedPath } from '../../project/project-path.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';

/** Reads a project-contained regular file, or returns undefined for anything else. */
const readProjectFile = Effect.fn(function* (projectRoot: string, path: string) {
  return yield* Effect.gen(function* () {
    const resolved = yield* resolveContainedPath(projectRoot, path, {
      expect: 'file',
      // Any unsafe path reads as absent, like a missing file.
      problem: (problem) => new Cause.NoSuchElementError(problem),
    });

    return yield* anchoredCall('readFile', resolved, () => readFile(resolved, 'utf8'));
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));
});

/**
 * Runs a case in a Vercel sandbox only when it attaches an exec metric. The sandbox starts with
 * every project file an exec metric's argv names, at the path the argv uses, because the command
 * runs from the workspace root. Other entries, such as `node` or a flag, come from the image. The
 * seed shares the sandbox's `outputBytes` cap, so an oversized script fails the case at start.
 */
const metricSandboxIsolation = (
  projectRoot: string,
  cases: readonly Pick<ResolvedEvalCaseInput, 'configured_index' | 'metrics'>[],
  options: NonNullable<Parameters<typeof VercelSandboxIsolation>[0]>,
): ((
  context: Parameters<CaseEnvironmentFactory>[0],
) => Effect.Effect<CaseEnvironment | undefined, Error>) =>
  Effect.fn(function* (
    context: Parameters<CaseEnvironmentFactory>[0],
  ): Effect.fn.Return<CaseEnvironment | undefined, Error> {
    const payload = cases.find((entry) => entry.configured_index === context.configuredIndex);

    const definitions = (payload?.metrics ?? []).flatMap(({ metric }) =>
      metric.definition.kind === 'exec' ? [metric.definition] : [],
    );

    if (definitions.length === 0) return undefined;
    const files: Record<string, string> = {};

    for (const { argv, cwd } of definitions) {
      for (const argument of argv.filter((entry) => !isAbsolute(entry))) {
        const content = yield* readProjectFile(projectRoot, join(cwd ?? '.', argument));

        if (content !== undefined) files[normalize(argument)] = content;
      }
    }

    const { vercelSandboxIsolation } = yield* loadExecutorAdapters;

    return yield* vercelSandboxIsolation({ ...options, files })(context);
  });

export { metricSandboxIsolation };
