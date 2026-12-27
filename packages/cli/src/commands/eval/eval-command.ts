import * as Effect from 'effect/Effect';
import * as Cause from 'effect/Cause';
import * as Exit from 'effect/Exit';
import {
  MAX_EVAL_CONCURRENCY,
  evalOutputModeSchema,
  type EvalEvent,
  type EvalOutputMode,
  type EvalRunRequest,
} from '@attest/contracts';
import type { Command } from 'commander';
import {
  AttestCliError,
  renderCliError,
  serializeCliError,
  type SerializedCliFailure,
} from '../../errors/cli-error.js';
import { setCliCommandHelpMetadata } from '../../help/command-help.js';
import { createCliSuccessResult, serializeCliResult } from '../../output/cli-protocol.js';
import {
  commonOption,
  nonInteractiveOption,
  outputOption,
  projectOption,
  promptContext,
} from '../shared/cli-options.js';
import type { CommandContext } from '../shared/command-context.js';
import { readOrBuildRequest } from '../shared/command-request.js';
import { localCloud, localEval } from '../shared/local-modules.js';
import {
  addEvalSelectionOptions,
  evalSelectionFields,
  type EvalSelectionOptions,
} from './eval-selection-options.js';
import { collectEvalEvents, renderHumanProgress, serializeEvalEvent } from './eval-event-stream.js';
import { executedRun, withRunDetails } from './executed-run.js';
import { failedRunResult, renderHumanFinalResult } from './eval-output.js';
import {
  createEvalCancelRequest,
  createEvalRunRequest,
  type EvalRunRequestFields,
} from './eval-request.js';

type CommonEvalOptions = {
  fromJson?: string;
  nonInteractive?: boolean;
  project?: string;
};

type EvalRunCliOptions = CommonEvalOptions &
  Omit<EvalRunRequestFields, 'caseIds' | 'datasetIds' | 'folders' | 'tags' | 'testIds'> &
  EvalSelectionOptions & { output?: EvalOutputMode; upload?: boolean };

type EvalCancelCliOptions = CommonEvalOptions & { force?: boolean; output?: 'human' | 'json' };

/** Builds the run request from flags, or reads it from `--from-json`. */
const readRunRequest = (
  options: EvalRunCliOptions,
  { command, context, testIds }: { command: Command; context: CommandContext; testIds: string[] },
) =>
  Effect.gen(function* () {
    const request = yield* readOrBuildRequest({
      command: 'eval.run',
      context,
      leaf: command,
      options,
      build: () =>
        createEvalRunRequest(
          { ...options, ...evalSelectionFields(options), testIds },
          promptContext(options, context.interaction, context.signal),
        ),
    });

    if (request.watch === true && (options.output ?? 'human') !== 'human') {
      return yield* new AttestCliError('cli_usage', '`--watch` requires human output.', {
        path: '/watch',
        hint: 'Remove --watch or use --output human.',
        details: { conflicting_fields: ['--output', '--watch'] },
      });
    }

    return request;
  });

/** Runs one eval, streaming progress or JSONL, and prints the final result in the chosen mode. */
const executeEvalRun = (
  request: EvalRunRequest,
  options: {
    project: string | undefined;
    signal: AbortSignal;
    context: CommandContext;
    /** Set when the request came from a file instead of flags. */
    fromJson: string | undefined;
    output: EvalOutputMode;
    upload: boolean;
  },
) =>
  Effect.gen(function* () {
    const { project, signal, context, fromJson, output, upload } = options;
    const overrides = context.services;
    // The eval adapter loads only without an override; the cloud adapter only for --upload.
    const execute = overrides?.eval?.runConfiguration ?? (yield* localEval).runConfiguration;
    const cloud = upload ? { ...(yield* localCloud), ...overrides?.cloud } : undefined;

    const uploadContext =
      cloud === undefined
        ? undefined
        : yield* cloud.resolveCloudUploadProject({
            client: yield* cloud.authenticatedCloudClient(context.credentialPath),
            workingDirectory: context.workingDirectory,
            project,
            signal,
          });

    const writeProgress = context.io.progress;

    const showingProgress = output === 'jsonl' || request.watch === true;

    const onProgress =
      overrides?.eval?.runConfiguration === undefined &&
      showingProgress &&
      writeProgress !== undefined
        ? (event: EvalEvent) =>
            Effect.promise(() => {
              if (event.event === 'run_started') context.setActiveRun(event.data.run_id);

              if (event.event === 'run_completed' || event.event === 'result')
                return Promise.resolve();

              const line =
                output === 'jsonl' ? serializeEvalEvent(event) : renderHumanProgress(event);

              return line === undefined ? Promise.resolve() : writeProgress(line);
            })
        : undefined;

    const source = yield* execute(request, {
      onProgress,
      onRepair: context.io.error,
      argv: context.argv,
      junitPathOrigin: fromJson === undefined ? 'flag' : 'file',
      output,
      project,
      signal,
      terminalFailure: (code, message, details) =>
        failedRunResult(serializeCliError(new AttestCliError(code, message, { details }))),
      workingDirectory: context.workingDirectory,
    });

    let uploadNotice: string | undefined;
    let publishTerminal: (failure?: SerializedCliFailure) => void = () => {};

    const events = yield* collectEvalEvents(source, {
      deferTerminal: (publish) => {
        publishTerminal = publish;
      },
      io: context.io,
      now: () => new Date(),
      onRunStarted: context.setActiveRun,
      progressWrittenByProducer: onProgress !== undefined,
      streamJsonl: output === 'jsonl',
      watch: request.watch === true,
    }).pipe(Effect.ensuring(Effect.sync(() => context.setActiveRun(undefined))));

    const final = events.at(-1);

    if (final?.event !== 'result') {
      return yield* Effect.fail(
        new AttestCliError('run_failed', 'Eval stream did not produce a final result.'),
      );
    }

    context.complete((failure) => {
      // A terminal infrastructure failure stays primary; pass/fail/cancel outcomes may still
      // become cleanup failures when the application closes its shared store.
      const primaryFailed = !final.data.result.ok && final.data.result.error.code !== 'cancelled';

      const cleanupFailure =
        primaryFailed || failure === undefined ? undefined : withRunDetails(failure, events);

      publishTerminal(cleanupFailure);
      const result = cleanupFailure === undefined ? final.data : failedRunResult(cleanupFailure);

      if (output === 'json') context.io.output(serializeCliResult(result.result));

      if (output === 'human') {
        if (!result.result.ok) context.io.error(renderCliError(result.result.error));
        context.io.output(renderHumanFinalResult(result, executedRun(result, events)));
      }

      if (uploadNotice !== undefined) context.io.error(uploadNotice);

      return result.exit_code;
    });

    const completed = events.findLast(
      (
        event,
      ): event is Extract<
        EvalEvent,
        {
          event: 'run_completed';
        }
      > => event.event === 'run_completed',
    );

    if (cloud !== undefined && uploadContext !== undefined && completed !== undefined) {
      const uploaded = yield* Effect.exit(
        Effect.suspend(() =>
          cloud.uploadCloudRun({
            ...uploadContext,
            runId: completed.data.run_id,
            signal,
          }),
        ),
      );

      if (Exit.isSuccess(uploaded)) uploadNotice = uploaded.value.url;
      else {
        if (Cause.hasInterrupts(uploaded.cause)) return yield* Effect.failCause(uploaded.cause);
        uploadNotice = renderCliError(serializeCliError(Cause.squash(uploaded.cause)).error);
      }
    }

    return final.data.exit_code;
  });

/** Registers `eval run` and `eval cancel`, which call the local eval runner directly. */
const registerEvalCommands = (context: CommandContext): void => {
  const evalCommand = context.program.command('eval').description('Run and cancel evaluations.');

  const run = addEvalSelectionOptions(
    evalCommand
      .command('run')
      .description('Run selected tests and persist one immutable evaluation.')
      .argument('[test-id...]', 'test ids; pass --all to select every test')
      .option('--all', 'run every test'),
  )
    .option('--agent <agent-id>', 'use this agent for every selected test in this run')
    .option('--first-turn-only', 'run and grade only the initial turn of each selected story')
    .option('--sample <n>', 'sample up to n matching cases across selected tests')
    .option(
      '--seed <seed>',
      'reproduce sample membership for an unchanged population; requires --sample',
    )
    .option(
      '--concurrency <n>',
      `override project and test concurrency (maximum ${MAX_EVAL_CONCURRENCY})`,
    )
    .option('--timeout <duration>', 'set a whole-run limit, such as 60s or 2m (no built-in limit)')
    .option(
      '--baseline <run-id>',
      'compare with a prior run; `latest` is the newest completed run of the same tests',
    )
    .option(
      '--junit <path>',
      'JUnit XML file to write, inside or outside the project; replaces an existing file',
    )
    .option('--upload', 'upload the finished run to Attest Cloud')
    .option('--watch', 'render live human progress')
    .option('--from-json <path|->', 'read one eval run request from a file or stdin')
    .addOption(commonOption(projectOption()))
    .addOption(commonOption(outputOption('output format', evalOutputModeSchema.literals)))
    .addOption(
      commonOption(nonInteractiveOption('disable prompts and fail when selection is missing')),
    )
    .action((testIds: string[], options: EvalRunCliOptions, command: Command) =>
      context.submit(
        Effect.gen(function* () {
          const { signal } = context;
          const request = yield* readRunRequest(options, { command, context, testIds });

          if (signal.aborted) {
            return yield* Effect.fail(
              new AttestCliError('cancelled', 'Evaluation was cancelled before execution.'),
            );
          }

          return yield* executeEvalRun(request, {
            project: options.project,
            signal,
            context,
            fromJson: options.fromJson,
            output: options.output ?? 'human',
            upload: options.upload === true,
          });
        }),
        {
          cancellation: 'owned',
          cancellationMessage: 'Evaluation was cancelled by a process signal.',
        },
      ),
    );

  setCliCommandHelpMetadata(run, {
    readsRequest: true,
    examples: [
      'attest eval run smoke --agent bot-v2 --baseline 01ARZ3NDEKTSV4RRFFQ69G5FAA',
      'attest eval run refund --case refund-basic --output human',
      'attest eval run shipping --case shipping-label --first-turn-only --output jsonl',
      'attest eval run refund --baseline latest',
      'attest eval run --all --concurrency 4 --timeout 2m --output json',
      'attest eval run --from-json ./eval-run.json',
    ],
    constraints: [
      'Provide one or more test ids or --all; the interactive wizard may supply the selection.',
      '--all and explicit test ids are mutually exclusive.',
      '--watch is available only with human output.',
      '--seed requires --sample; filters apply before sampling across selected tests.',
      'JSONL ends with exactly one result event and uses contiguous zero-based sequences.',
    ],
    options: {
      all: { conflicts: ['test-id'] },
      seed: { implies: ['sample'] },
      watch: { conflicts: ['--output json', '--output jsonl'] },
    },
  });

  const cancel = evalCommand
    .command('cancel')
    .description('Request cancellation of one immutable eval run.')
    .argument('[run-id]', 'eval run id, or latest')
    .option('--force', 'mark a run interrupted when you know its unverified owner is gone')
    .option('--from-json <path|->', 'read one cancellation request from a file or stdin')
    .addOption(commonOption(projectOption()))
    .addOption(commonOption(outputOption('output format')))
    .addOption(
      commonOption(nonInteractiveOption('disable prompts and fail when the run id is missing')),
    )
    .action((runId: string | undefined, options: EvalCancelCliOptions, command: Command) =>
      context.submit(
        Effect.gen(function* () {
          const request = yield* readOrBuildRequest({
            command: 'eval.cancel',
            context,
            leaf: command,
            options,
            build: () => createEvalCancelRequest(runId, options.force),
          });

          const cancel =
            context.services?.eval?.cancelConfiguration ?? (yield* localEval).cancelConfiguration;

          const result = yield* cancel(request, {
            project: options.project,
            workingDirectory: context.workingDirectory,
          });

          if (options.output === 'json') {
            const document = createCliSuccessResult(
              'eval.cancel',
              { run_id: result.runId, status: result.status },
              { projectHashBefore: result.projectHash, projectHashAfter: result.projectHash },
            );

            context.io.output(serializeCliResult(document));

            return;
          }

          const status =
            result.status === 'interrupted'
              ? 'the owner exited. Marked the run failed (interrupted).'
              : `${result.status.replaceAll('_', ' ')}.`;

          context.io.output(`Run ${result.runId}: ${status}`);
        }),
      ),
    );

  setCliCommandHelpMetadata(cancel, {
    readsRequest: true,
    examples: [
      'attest eval cancel latest',
      'attest eval cancel 01ARZ3NDEKTSV4RRFFQ69G5FAV --output json',
      'attest eval cancel 01ARZ3NDEKTSV4RRFFQ69G5FAV --force',
      'attest eval cancel --from-json ./eval-cancel.json',
    ],
    constraints: ['Provide one run id argument or one complete --from-json request.'],
  });
};

export { registerEvalCommands };
