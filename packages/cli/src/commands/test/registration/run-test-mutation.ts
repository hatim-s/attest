import * as Effect from 'effect/Effect';
import type { CliWarning } from '@tasdiq/contracts';
import type { TestAuthoringCommand } from '@tasdiq/local/test';
import type { Command } from 'commander';

import { outputFormat, type MutationCliOptions } from '../../shared/cli-options.js';
import type { CommandContext } from '../../shared/command-context.js';
import { registerMutationAction, type MutationAction } from '../../shared/command-request.js';
import { renderCommandResult } from '../../shared/command-result.js';
import { localTest } from '../../shared/local-modules.js';

/** Supplies invocation dependencies for test authoring; callers own result presentation. */
const runTestMutation = (
  request: TestAuthoringCommand,
  options: MutationCliOptions,
  context: CommandContext,
  preparedImportSource?: Uint8Array,
) =>
  Effect.flatMap(localTest, ({ runTestMutationCommand }) =>
    runTestMutationCommand({
      preparedImportSource,
      project: options.project,
      readImportStdin: context.interaction.readImportStdin,
      readStdin: context.interaction.readStdin,
      request,
      workingDirectory: context.workingDirectory,
    }),
  );

/** Runs a test mutation and publishes its terminal result in the selected output format. */
const runAndRenderTestMutation = (
  request: TestAuthoringCommand,
  options: MutationCliOptions,
  context: CommandContext,
  flagWarnings: readonly CliWarning[] = [],
) =>
  Effect.gen(function* () {
    const result = yield* runTestMutation(request, options, context);
    const warnings = [...flagWarnings, ...(result.warnings ?? [])];

    context.io.output(
      renderCommandResult(request.command, outputFormat(options), { ...result, warnings }),
    );
  });

/** Attaches a test mutation with the standard result publisher unless it needs a preview. */
const registerTestMutationAction = <
  TCommand extends TestAuthoringCommand['command'],
  Options extends MutationCliOptions = MutationCliOptions,
>(
  leaf: Command,
  context: CommandContext,
  action: Omit<MutationAction<TCommand, Options>, 'execute'> &
    Partial<Pick<MutationAction<TCommand, Options>, 'execute'>>,
): void =>
  registerMutationAction(leaf, context, {
    ...action,
    execute:
      action.execute ??
      function* ({ request, options }) {
        yield* runAndRenderTestMutation(request, options, context);
      },
  });

export { registerTestMutationAction, runAndRenderTestMutation, runTestMutation };
