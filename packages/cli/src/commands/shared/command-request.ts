import * as Effect from 'effect/Effect';
import type { CommandRequest } from '@tasdiq/contracts';
import type { Command } from 'commander';

import { TasdiqCliError, type CliCommandFailure } from '../../errors/cli-error.js';
import { promptContext, requestOverlaps, type MutationCliOptions } from './cli-options.js';
import type { CommandContext } from './command-context.js';
import { localAgent } from './local-modules.js';
import type { PromptContext } from './required-input.js';

type CommandRequestFor<TCommand extends CommandRequest['command']> = Extract<
  CommandRequest,
  { command: TCommand }
>;

type MutationProgram<A> = Generator<Effect.Effect<unknown, CliCommandFailure>, A, never>;

type MutationAction<TCommand extends CommandRequest['command'], Options> = {
  command: TCommand;
  build: (
    args: readonly string[],
    options: Options,
    prompt: PromptContext,
  ) => MutationProgram<CommandRequestFor<TCommand>>;
  execute: (input: {
    request: CommandRequestFor<TCommand>;
    options: Options;
    prompt: PromptContext;
  }) => MutationProgram<void>;
};

type RequestInvocation<TCommand extends CommandRequest['command']> = {
  command: TCommand;
  context: Pick<CommandContext, 'interaction' | 'workingDirectory'>;
  /** The parsed Commander leaf, whose authored flags and arguments must not overlap the request. */
  leaf: Command;
};

type ReadOrBuildRequestOptions<
  TCommand extends CommandRequest['command'],
  E,
> = RequestInvocation<TCommand> & {
  build: () => Effect.Effect<CommandRequestFor<TCommand>, E>;
  options: { fromJson?: string };
};

/**
 * Rejects flags and arguments next to `--from-json`. A request document is complete, so any
 * flag beside it would be silently ignored.
 */
const assertNoRequestOverlap = Effect.fn('assertNoRequestOverlap')(function* (leaf: Command) {
  const conflicts = requestOverlaps(leaf);

  if (conflicts.length === 0) return;

  return yield* new TasdiqCliError('cli_usage', '--from-json already holds the whole request.', {
    path: conflicts[0],
    hint: `Remove ${conflicts.join(' and ')}, or put ${conflicts.length === 1 ? 'it' : 'them'} in the file.`,
    details: { conflicting_fields: conflicts },
  });
});

/** True when the request names stdin as its import source, case file or fixture. */
const requestReadsStdin = (request: CommandRequest): boolean =>
  ('source' in request && request.source === '-') ||
  ('case_import' in request && request.case_import?.source === '-') ||
  ('fixture' in request && request.fixture === '-');

/** Reads the `--from-json` request after rejecting authored flags and a doubly used stdin. */
const readJsonRequest = <TCommand extends CommandRequest['command']>({
  command,
  context,
  leaf,
  fromJson,
}: RequestInvocation<TCommand> & { fromJson: string }) =>
  Effect.gen(function* () {
    yield* assertNoRequestOverlap(leaf);

    const { readCommandRequest } = yield* localAgent;

    const request = yield* readCommandRequest(command, fromJson, {
      readStdin: context.interaction.readStdin,
      workingDirectory: context.workingDirectory,
    });

    if (fromJson === '-' && requestReadsStdin(request)) {
      return yield* Effect.fail(
        new TasdiqCliError('cli_usage', 'The command request and its source cannot share stdin.', {
          path: '--from-json',
          hint: 'Put either the command request or the source it reads in a file.',
        }),
      );
    }

    return request;
  });

/**
 * Returns the `--from-json` request, or validates the one built from flags, through the same
 * published schema. Both routes reach the local command with one shape.
 */
const readOrBuildRequest = <TCommand extends CommandRequest['command'], E>({
  build,
  options,
  ...read
}: ReadOrBuildRequestOptions<TCommand, E>) =>
  Effect.gen(function* () {
    const { fromJson } = options;

    if (fromJson === undefined) {
      const { validateCommandRequest } = yield* localAgent;

      return yield* validateCommandRequest(read.command, yield* build());
    }

    return yield* readJsonRequest({ ...read, fromJson });
  });

/** Attaches the request and execution path after the leaf's grammar has been registered. */
const registerMutationAction = <
  TCommand extends CommandRequest['command'],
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
          // These authoring arguments are optional strings without defaults or parsers.
          build: () => Effect.gen(() => build(leaf.args, options, prompt)),
        });

        if (context.signal.aborted)
          return yield* new TasdiqCliError('cancelled', 'Command cancelled.');

        yield* Effect.gen(() => execute({ request, options, prompt }));
      }),
      // Once execution starts, report the transaction's outcome after it settles.
      { cancellation: 'shutdown' },
    );
  });
};

export {
  assertNoRequestOverlap,
  readJsonRequest,
  readOrBuildRequest,
  registerMutationAction,
  type MutationAction,
};
