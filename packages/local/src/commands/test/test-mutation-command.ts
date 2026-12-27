import * as Effect from 'effect/Effect';
import type { ChangeResult } from '@attest/contracts';

import type { CommandResult } from '../shared/command-result.js';
import { nextCommand } from '../shared/next-command.js';
import { executeProjectMutation, loadMutationProject } from '../shared/project-mutation.js';

import { ungradedTestWarnings } from './ungraded-test-warnings.js';
import { buildMutation } from './test-mutation-build.js';
import type { MutationBuildResult, TestMutationCommandOptions } from './test-mutation-types.js';

/** Executes one normalized authoring request through the shared hash-guarded transaction writer. */
const runTestMutationCommand = Effect.fn('runTestMutationCommand')(function* (
  options: TestMutationCommandOptions,
) {
  const loaded = yield* loadMutationProject(options);

  const built: MutationBuildResult = yield* buildMutation(loaded, options.request, options);

  const mutation = yield* executeProjectMutation({
    loaded,
    request: options.request,
    mutation: {
      candidate: built.candidate,
      renames: built.renames,
      warnings: built.warnings?.map(({ message }) => message),
    },
  });

  const dryRun = options.request.dry_run === true;

  let result: ChangeResult = {
    committed: mutation.committed,
    dry_run: dryRun,
    resource: built.resource,
    operations: mutation.diff.operations,
  };

  if (!dryRun) result = { ...result, next_command: nextCommand(built.candidate, built.resource) };

  if (built.affectedTests !== undefined)
    result = { ...result, affected_test_ids: built.affectedTests };

  if (built.importResult !== undefined) {
    const { counts, decisions, format, preview, sourceHash } = built.importResult;

    result = {
      ...result,
      import: { format, counts, decisions, preview, source_content_hash: sourceHash },
    };
  }

  const warnings =
    options.request.command === 'test.add' || options.request.command === 'test.edit'
      ? [...(built.warnings ?? []), ...ungradedTestWarnings(built.candidate, [built.resource.id])]
      : built.warnings;

  return {
    operation: 'mutation' as const,
    projectHashBefore: mutation.projectHashBefore,
    projectHashAfter: mutation.projectHashAfter,
    result,
    warnings,
  } satisfies CommandResult<'mutation', ChangeResult>;
});

export { runTestMutationCommand };
