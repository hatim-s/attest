import * as Effect from 'effect/Effect';
import { runTestMutationCommand, type TestAuthoringCommand } from '@attest/local/test';
import type { Command } from 'commander';

import type { CliCommandFailure } from '../../../errors/cli-error.js';
import { outputFormat, promptContext, type MutationCliOptions } from '../../shared/cli-options.js';
import type { CommandContext } from '../../shared/command-context.js';
import { readOrBuildRequest } from '../../shared/command-request.js';
import { renderCommandResult } from '../../shared/command-result.js';
import type { PromptContext } from '../../shared/required-input.js';

type MutationRequest<TCommand> = Extract<TestAuthoringCommand, { command: TCommand }>;

type MutationProgram<A> = Generator<Effect.Effect<unknown, CliCommandFailure>, A, never>;

type MutationAction<TCommand extends TestAuthoringCommand['command'], Options> = {
  command: TCommand;
  build: (
    args: readonly string[],
    options: Options,
    prompt: PromptContext,
  ) => MutationProgram<MutationRequest<TCommand>>;
  /** Imports and removals can preview or confirm before publishing a result. */
  execute?: (input: {
    request: MutationRequest<TCommand>;
    options: Options;
    prompt: PromptContext;
  }) => MutationProgram<void>;
};

/** Supplies invocation dependencies for test authoring; callers own result presentation. */
const runTestMutation = (
  request: TestAuthoringCommand,
  options: MutationCliOptions,
  context: CommandContext,
  preparedImportSource?: Uint8Array,
) =>
  runTestMutationCommand({
    preparedImportSource,
    project: options.project,
    readImportStdin: context.interaction.readImportStdin,
    readStdin: context.interaction.readStdin,
    request,
    workingDirectory: context.workingDirectory,
  });

/** Runs a test mutation and publishes its terminal result in the selected output format. */
const runAndRenderTestMutation = (
  request: TestAuthoringCommand,
  options: MutationCliOptions,
  context: CommandContext,
) =>
  Effect.gen(function* () {
    const result = yield* runTestMutation(request, options, context);

    context.io.output(renderCommandResult(request.command, outputFormat(options), result));
  });

/** Attaches the request and execution path after the leaf's grammar has been registered. */
const registerTestMutationAction = <
  TCommand extends TestAuthoringCommand['command'],
  Options extends MutationCliOptions = MutationCliOptions,
>(
  leaf: Command,
  context: CommandContext,
  { command, build, execute }: MutationAction<TCommand, Options>,
): void => {
  leaf.action(() => {
    const options = leaf.opts<Options>();

    context.submit(
      Effect.gen(function* () {
        const prompt = promptContext(options, context.interaction, context.signal);

        const request = yield* readOrBuildRequest({
          command,
          context,
          leaf,
          options,
          // Test authoring arguments are optional strings without defaults or parsers.
          build: () => Effect.gen(() => build(leaf.args, options, prompt)),
        });

        if (execute !== undefined) {
          return yield* Effect.gen(() => execute({ request, options, prompt }));
        }

        yield* runAndRenderTestMutation(request, options, context);
      }),
    );
  });
};

export { registerTestMutationAction, runAndRenderTestMutation, runTestMutation };
