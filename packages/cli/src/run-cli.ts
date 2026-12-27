import * as Effect from 'effect/Effect';
import * as Cause from 'effect/Cause';
import * as Exit from 'effect/Exit';
import { evalOutputModeSchema, tryPromiseClassify, type CliExitCode } from '@attest/contracts';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';

import { Command, CommanderError } from 'commander';

import { localApplication, localEval } from './commands/shared/local-modules.js';
import { withCommandSignals } from './commands/shared/process-signals.js';
import { createCommandOutput } from './commands/shared/command-output.js';
import { registerAgentCommands } from './commands/agent/register-agent-commands.js';
import { registerCloudCommands } from './commands/cloud/register-cloud-commands.js';
import { registerEvalCommands } from './commands/eval/eval-command.js';
import { renderEvalFailureEvent, renderEvalResultLine } from './commands/eval/eval-output.js';
import { registerMetricCommands } from './commands/metric/register-metric-commands.js';
import {
  registerListCommand,
  registerProjectCommands,
  registerSchemaCommands,
} from './commands/register-project-resource-commands.js';
import {
  registerDiffCommand,
  registerProtocolCommands,
  registerReportCommand,
  registerTraceCommands,
  registerWebCommand,
} from './commands/register-root-commands.js';
import { registerShowCommand } from './commands/show/register-show-command.js';
import {
  createDefaultCliInteraction,
  type CliInteraction,
} from './commands/shared/cli-interaction.js';
import {
  inheritCommonOptions,
  nonInteractiveOption,
  outputOption,
  projectOption,
} from './commands/shared/cli-options.js';
import {
  resolveAttestPaths,
  type CliIo,
  type CommandContext,
  type CommandProgram,
  type CliServices,
} from './commands/shared/command-context.js';
import { assertOptionValues, readArgv } from './commands/shared/read-argv.js';
import { toTerminalText } from './commands/shared/terminal-text.js';
import { registerTestCommands } from './commands/test/registration/register-test-commands.js';
import { nameTypedInput } from './errors/caller-path.js';
import {
  AttestCliError,
  renderCliError,
  serializeCliCause,
  serializeCliError,
  type CliFailure,
  type SerializedCliFailure,
} from './errors/cli-error.js';
import {
  createCliHelp,
  formatHelp,
  resultCommandName,
  setCliCommandHelpMetadata,
} from './help/command-help.js';
import { explainUsageError } from './help/suggest-usage.js';
import {
  createCliFailureResult,
  createCliSuccessResult,
  serializeCliResult,
} from './output/cli-protocol.js';

const require = createRequire(import.meta.url);

type PackageMetadata = {
  name: string;
  version: string;
};

type RunCliOptions = {
  interaction?: Partial<CliInteraction>;
  services?: CliServices;
  io?: CliIo;
  outputSignal?: AbortSignal;
  workingDirectory?: string;
};

/** Exit code of a command that worked but whose output the reader did not get. */
const OUTPUT_LOST_EXIT: CliExitCode = 4;

/** Every line of human output passes here, so no command can print a raw escape sequence. */
const terminalSafeIo = (io: CliIo): CliIo => {
  const { progress } = io;

  return {
    error: (message) => io.error(toTerminalText(message)),
    output: (message) => io.output(toTerminalText(message)),
    progress: progress === undefined ? undefined : (message) => progress(toTerminalText(message)),
  };
};

type CliProgram = { failingCommand: () => Command | undefined; program: Command };

type CliCompletion = { publish: (failure?: SerializedCliFailure) => number };

/** Builds the public command tree; the returned leaf getter names the command that failed. */
const createProgram = (
  context: Omit<CommandContext, 'program'>,
  writeCommander: (message: string) => void,
): CliProgram => {
  // SAFETY: This package's checked-in manifest owns the required name and version fields.
  const packageMetadata = require('../package.json') as PackageMetadata;

  const program = new Command()
    .name('attest')
    .enablePositionalOptions()
    .description('Run reproducible evaluations for CLI and HTTP AI agents.')
    .version(packageMetadata.version)
    .configureHelp({ formatHelp })
    // explainUsageError names the closest options and commands in every output mode.
    .showSuggestionAfterError(false)
    .configureOutput({ writeOut: writeCommander, writeErr: writeCommander })
    .addOption(projectOption())
    .addOption(
      outputOption(
        'output format; json never prompts, and jsonl is for `attest eval run`',
        evalOutputModeSchema.literals,
      ),
    )
    .addOption(nonInteractiveOption());

  const commandContext = { ...context, program };
  // Help lists the commands in this order: set up, build a test, run it, read results, the rest.
  registerProjectCommands(commandContext);
  registerAgentCommands(commandContext);
  registerMetricCommands(commandContext);
  registerTestCommands(commandContext);
  registerEvalCommands(commandContext);
  registerListCommand(commandContext);
  registerShowCommand(commandContext);
  registerDiffCommand(commandContext);
  registerReportCommand(commandContext);
  registerWebCommand(commandContext);
  registerTraceCommands(commandContext);
  registerCloudCommands(commandContext);
  registerSchemaCommands(commandContext);
  registerProtocolCommands(commandContext);
  setCliCommandHelpMetadata(program, {
    examples: [
      'attest init --name support',
      'attest agent add bot --argv-json \'["node","agent.mjs"]\'',
      'attest test add smoke --agent bot --cases cases.csv --check output-contains',
      'attest eval run smoke',
      'attest help --output json',
    ],
  });

  let failing: Command | undefined;

  const trackFailures = (command: Command): void => {
    command.exitOverride((error) => {
      failing = command;
      throw error;
    });
    command.commands.forEach(trackFailures);
  };

  trackFailures(program);
  program.hook('preAction', (_root, leaf) => {
    failing = leaf;
    inheritCommonOptions(program, leaf);
  });

  return { failingCommand: () => failing, program };
};

/** Parses one CLI invocation and returns an exit code without terminating embedders or tests. */
const runCli = async (argv: string[], options: RunCliOptions = {}): Promise<number> => {
  const output = new AbortController();
  const writer = options.io === undefined ? createCommandOutput(() => output.abort()) : undefined;
  const rawIo = options.io ?? writer?.io;

  if (rawIo === undefined) throw new Error('No CLI output writer is available.');
  const io = terminalSafeIo(rawIo);

  const completion: CliCompletion = {
    publish: (failure) => {
      if (failure !== undefined) io.error(renderCliError(failure.error));

      return failure?.exitCode ?? 0;
    },
  };

  const outputSignal =
    options.outputSignal === undefined
      ? output.signal
      : AbortSignal.any([output.signal, options.outputSignal]);

  let exitCode: number;
  let delivered = true;

  try {
    const exit = await Effect.runPromiseExit(
      withCommandSignals(
        ({ signal, setActiveRun }) =>
          runCliApplication(argv, { ...options, io }, completion, signal, setActiveRun),
        {
          outputSignal,
          onInterrupt: (id) => {
            io.error(`Cancelling run ${id}. Press Ctrl+C again to stop now.`);
            io.error('Waiting for run cleanup, including the after_run hook if configured.');
          },
          onForce: (id) =>
            Effect.runPromiseExit(
              Effect.flatMap(localEval, ({ controlRunProcessGroups }) =>
                controlRunProcessGroups(id, 'force'),
              ),
            ).then((exit) => {
              if (Exit.isFailure(exit))
                io.error('Could not force-stop the run process groups. Waiting for cancellation.');
            }),
        },
      ),
    );

    if (Exit.isFailure(exit)) {
      exitCode = completion.publish(serializeCliError(Cause.squash(exit.cause)));
    } else {
      completion.publish();
      exitCode = exit.value;
    }
  } finally {
    if (writer !== undefined) ({ delivered } = await writer.close());
  }

  // The caller has no complete answer, so this is not a success, whatever the command did.
  return exitCode === 0 && !delivered ? OUTPUT_LOST_EXIT : exitCode;
};

/**
 * Parses Commander input, then executes the selected Effect inside the application scope. Help,
 * version and usage errors return before the application module loads, so they stay cheap.
 */
const runCliApplication = (
  argv: string[],
  options: RunCliOptions & { io: CliIo },
  completion: CliCompletion,
  signal: AbortSignal,
  setActiveRun: CommandContext['setActiveRun'],
) =>
  Effect.gen(function* () {
    let selected: CommandProgram | undefined;

    let cancellation: Parameters<CommandContext['submit']>[1];

    const interaction = { ...createDefaultCliInteraction(signal), ...options.interaction };

    const prompt: CliInteraction['prompt'] = (question, options) =>
      interaction.prompt(toTerminalText(question), {
        ...options,
        signal: options?.signal ?? signal,
      });

    const { io } = options;
    const workingDirectory = options.workingDirectory ?? process.cwd();
    // The help and version text that Commander prints waits until the output mode is known.
    const commanderOutput: string[] = [];

    const { failingCommand, program } = createProgram(
      {
        argv,
        signal,
        setActiveRun,
        submit: (program, options) => {
          selected = program;
          cancellation = options;
        },
        complete: (publish) => {
          completion.publish = publish;
        },
        services: options.services,
        interaction: { ...interaction, prompt },
        io,
        // Path resolution never rejects, so a rejection is a defect.
        ...(yield* Effect.promise(() =>
          resolveAttestPaths({
            attestHome: process.env.ATTEST_HOME,
            homeDirectory: homedir(),
            workingDirectory,
          }),
        )),
        workingDirectory,
      },
      (message) => commanderOutput.push(message),
    );

    const reading = readArgv(program, argv);

    const reportFailure = (reported: SerializedCliFailure, usageError?: CommanderError): number => {
      const leaf = failingCommand() ?? reading.leaf;

      const failure = {
        ...reported,
        error:
          usageError === undefined
            ? nameTypedInput(reported.error, leaf)
            : { ...reported.error, ...explainUsageError(usageError, leaf) },
      };

      const command = resultCommandName(leaf);
      const { output } = reading;

      if (output === 'jsonl' && command === 'eval.run') {
        io.output(renderEvalFailureEvent(failure));
      } else if (output !== undefined) {
        io.output(serializeCliResult(createCliFailureResult(command, failure.error)));
      } else if (usageError?.code === 'commander.help') {
        commanderOutput.forEach(io.error);
      } else {
        io.error(renderCliError(failure.error));

        if (usageError === undefined && leaf.parent?.name() === 'eval')
          io.output(renderEvalResultLine(failure.exitCode));
      }

      return failure.exitCode;
    };

    /** Answers `--version` or `--help` with the document their commands would return. */
    const answerInformation = (information: CommanderError) =>
      information.code === 'commander.version'
        ? createCliSuccessResult('version', { version: program.version() })
        : createCliSuccessResult('help', createCliHelp(failingCommand() ?? program));

    completion.publish = (failure) => {
      return failure === undefined ? 0 : reportFailure(failure);
    };

    const parsed = yield* Effect.exit(
      // Parsing rejects with Commander usage errors and option validation; anything else is a
      // defect. Both reach the same report through `Cause.squash`.
      tryPromiseClassify(
        async () => {
          assertOptionValues(reading);
          await program.parseAsync(argv, { from: 'user' });
        },
        (error) =>
          error instanceof CommanderError || error instanceof AttestCliError ? error : undefined,
      ),
    );

    const cancelled = Effect.callback<never, AttestCliError>((resume) => {
      const abort = () =>
        resume(Effect.fail(new AttestCliError('cancelled', 'Command cancelled.')));

      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });

      return Effect.sync(() => signal.removeEventListener('abort', abort));
    });

    // Owners join terminal evidence or normal shutdown before the root reports failures.
    const execution =
      selected === undefined
        ? undefined
        : cancellation?.cancellation === 'owned'
          ? selected.pipe(
              Effect.catchCause((cause) => {
                const error = Cause.squash(cause);

                if (!signal.aborted) return Effect.failCause(cause);

                return Effect.fail(
                  new AttestCliError(
                    'cancelled',
                    cancellation?.cancellationMessage ?? 'Command cancelled.',
                    { cause: error },
                  ),
                );
              }),
            )
          : cancellation?.cancellation === 'shutdown'
            ? selected
            : Effect.raceFirst(selected, cancelled);

    /**
     * Turns the command Exit into the exit code, or fails with its Cause after arranging how the
     * root publishes it. Inside the application this runs before admitted runs are joined, so
     * the application sees the failure first; publication waits for release.
     */
    const settle = (executed: Exit.Exit<CliExitCode | void, CliFailure>) => {
      // A command that published its own verdict, such as a failed eval gate, returns its code;
      // store release can still replace that verdict.
      if (Exit.isSuccess(executed)) return Effect.succeed(executed.value ?? 0);

      const error = Cause.squash(executed.cause);

      if (error instanceof CommanderError && error.exitCode === 0) {
        if (reading.output === undefined) commanderOutput.forEach(io.output);
        else io.output(serializeCliResult(answerInformation(error)));

        return Effect.succeed(0);
      }

      const failure = serializeCliCause(executed.cause);
      // Commander already owns this primary failure; a later store release cannot replace it.
      completion.publish = () =>
        reportFailure(failure, error instanceof CommanderError ? error : undefined);

      return Effect.failCause(executed.cause);
    };

    if (Exit.isFailure(parsed) || execution === undefined)
      return yield* settle(Exit.asVoid(parsed));

    // Only a selected command opens the application, so `--help` never loads the store owner.
    const { withEvalApplication } = yield* localApplication;

    // Commander selects the program; its application owner observes the complete command Exit.
    return yield* withEvalApplication(Effect.flatMap(Effect.exit(execution), settle), (message) =>
      io.error(`Warning: ${message}`),
    );
  });

export { runCli, type RunCliOptions };
