import type { Command } from 'commander';
import * as Effect from 'effect/Effect';
import type {
  RunViewCommandOptions,
  ViewScope,
  RunReportCommandOptions,
  RunTraceConvertCommandOptions,
} from '@tasdiq/local/runs';

import { TasdiqCliError } from '../errors/cli-error.js';
import { createCliErrorCatalog, renderCliErrorCatalog } from '../errors/error-catalog.js';
import { createCliHelp, setCliCommandHelpMetadata } from '../help/command-help.js';
import { findCommand } from '../help/command-path.js';
import { renderRunComparison } from '../output/render-output.js';
import { openBrowser } from '../view/open-browser.js';
import {
  addCommonOptions,
  commonOption,
  outputFormat,
  outputOption,
  type CommonCliOptions,
} from './shared/cli-options.js';
import type { CommandContext } from './shared/command-context.js';
import { renderResult } from './shared/command-result.js';
import { localRuns } from './shared/local-modules.js';

type StoreOptions = CommonCliOptions & { store?: string };

type ViewCommandOptions = StoreOptions &
  Required<Pick<RunViewCommandOptions, 'port'>> & {
    all?: boolean;
    open: boolean;
  };

type ReportCommandOptions = StoreOptions &
  Pick<RunReportCommandOptions, 'force'> & { outputFile?: string };

type TraceConvertCommandOptions = CommonCliOptions &
  Pick<RunTraceConvertCommandOptions, 'force' | 'traceId'> & { outputFile?: string };

type ProtocolCommandOptions = {
  output: 'human' | 'json';
};

const parsePort = (value: string): number => {
  const port = Number(value);

  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new TasdiqCliError('cli_usage', 'Web port must be an integer from 0 to 65535.', {
      path: '--port',
      hint: 'Pass an integer from 0 to 65535.',
    });
  }

  return port;
};

/** Adds the common options, and `--store` for a run store outside a project. */
const addStoreOptions = (command: Command): Command =>
  addCommonOptions(
    command.option('--store <path>', "run store file to read instead of the project's own"),
  );

/** `--all` serves the registry; otherwise one store, the discovered project's by default. */
const viewScope = (options: ViewCommandOptions, registryPath: string): ViewScope => {
  if (options.all !== true)
    return { kind: 'store', project: options.project, storePath: options.store };

  if (options.store !== undefined) {
    throw new TasdiqCliError(
      'cli_usage',
      '`--all` serves every registered project; drop `--store`.',
      {
        path: '--all',
        hint: 'Pass either `--all` or `--store <path>`, not both.',
      },
    );
  }

  return { kind: 'registry', registryPath };
};

/** Registers `web`, the local dashboard. */
const registerWebCommand = ({
  io,
  program,
  registryPath,
  signal,
  submit,
  workingDirectory,
}: CommandContext): void => {
  const web = addStoreOptions(
    program
      .command('web')
      .description('Open the local dashboard for this project, or for every registered project.'),
  )
    .option('--all', 'serve every project in the global registry')
    .option('--port <port>', 'loopback port; 0 chooses a free port', parsePort, 4412)
    .option('--no-open', 'do not launch a browser')
    .action((options: ViewCommandOptions, command: Command) =>
      submit(
        Effect.gen(function* () {
          const { runViewCommand } = yield* localRuns;

          yield* runViewCommand({
            onRepair: io.error,
            allowPortFallback: command.getOptionValueSource('port') !== 'cli',
            onReady: async ({ url }) => {
              const address =
                new URL(url).port === '4412' &&
                process.env.PORTLESS_URL === 'http://tasdiq.localhost'
                  ? 'http://tasdiq.localhost/'
                  : url;

              io.output(
                renderResult(
                  'web',
                  outputFormat(options),
                  { url: address },
                  () => `Tasdiq web: ${address}\nPress Ctrl+C to stop.`,
                ),
              );

              if (options.open) await openBrowser(address);
            },
            port: options.port,
            scope: viewScope(options, registryPath),
            signal,
            workingDirectory,
          }).pipe(
            Effect.mapError((error) =>
              'code' in error && error.code === 'EADDRINUSE'
                ? new TasdiqCliError('web_port_in_use', `Port ${options.port} is already in use.`, {
                    path: '--port',
                    hint: 'Pass --port 0 to choose a free port.',
                    cause: error,
                  })
                : error,
            ),
          );
        }),
        { cancellation: 'shutdown' },
      ),
    );

  setCliCommandHelpMetadata(web, {
    examples: ['tasdiq web', 'tasdiq web --all --no-open --port 0'],
  });
};

/** Registers `report`, which writes one run as an HTML file. */
const registerReportCommand = ({ io, program, submit, workingDirectory }: CommandContext): void => {
  const report = addStoreOptions(
    program
      .command('report')
      .description('Write a self-contained HTML report for one persisted run.'),
  )
    .argument('<run-id>', 'run id to export, or `latest`')
    .option('--output-file <path>', 'HTML file to write (default: tasdiq-report-<run-id>.html)')
    .option('--force', 'replace an existing report')
    .action((runId: string, options: ReportCommandOptions) =>
      submit(
        Effect.gen(function* () {
          const { runReportCommand } = yield* localRuns;

          const result = yield* runReportCommand({
            onRepair: io.error,
            force: options.force,
            outputPath: options.outputFile,
            runId,
            project: options.project,
            storePath: options.store,
            workingDirectory,
          });

          io.output(
            renderResult(
              'report',
              outputFormat(options),
              {
                run_id: result.runId,
                output_path: result.outputPath,
                total_cases: result.totalCaseCount,
                omitted_cases: result.totalCaseCount - result.caseCount,
              },
              ({ output_path }) => `Wrote ${result.caseCount}-case report to ${output_path}`,
            ),
          );

          if (result.truncated) {
            io.error(
              `report_truncated: Included the first ${result.caseCount} of ${result.totalCaseCount} cases.`,
            );
          }
        }),
      ),
    );

  setCliCommandHelpMetadata(report, {
    examples: ['tasdiq report latest --output-file artifacts/run.html --output json'],
  });
};

/** Registers the `trace` group. */
const registerTraceCommands = ({ io, program, submit, workingDirectory }: CommandContext): void => {
  const trace = program.command('trace').description('Convert and inspect trace data.');

  // It reads no project and asks nothing, so of the common options it takes only the format.
  const traceConvert = trace
    .command('convert')
    .description('Convert OTLP JSON or JSONL exports to tasdiq.trace JSON.')
    .addOption(commonOption(outputOption()))
    .argument('<input>', 'OTLP JSON or JSONL input path')
    .option('--trace-id <trace-id>', 'trace id to select from a multi-trace export')
    .option('--output-file <path>', 'trace file to write; without it the trace goes to stdout')
    .option('--force', 'replace an existing output file')
    .action((inputPath: string, options: TraceConvertCommandOptions) =>
      submit(
        Effect.gen(function* () {
          const { runTraceConvertCommand } = yield* localRuns;

          const result = yield* runTraceConvertCommand({
            force: options.force,
            inputPath,
            outputPath: options.outputFile,
            traceId: options.traceId,
            workingDirectory,
          });

          const { json, outputPath, trace, warnings } = result;
          const converted = { trace_id: trace.trace_id, span_count: trace.spans.length };
          const format = outputFormat(options);

          // The trace itself goes to stdout, so a warning there would break the document.
          if (format === 'human')
            for (const { message } of warnings) io.error(`Warning: ${message}`);

          io.output(
            renderResult(
              'trace.convert',
              format,
              outputPath === undefined
                ? { ...converted, trace }
                : { ...converted, output_path: outputPath },
              ({ span_count, trace_id }) =>
                outputPath === undefined
                  ? json
                  : `Wrote ${span_count}-span trace ${trace_id} to ${outputPath}`,
              warnings,
            ),
          );
        }),
      ),
    );

  setCliCommandHelpMetadata(trace, {
    examples: ['tasdiq trace convert export.json --output-file trace.json'],
  });
  setCliCommandHelpMetadata(traceConvert, {
    examples: ['tasdiq trace convert export.json --output-file trace.json'],
  });
};

/** Registers `diff`, which compares two runs. */
const registerDiffCommand = ({ io, program, submit, workingDirectory }: CommandContext): void => {
  const diffCommand = addStoreOptions(
    program.command('diff').description('Compare two persisted runs.'),
  )
    .argument('<baseline-run-id>', 'baseline run id, or `latest`')
    .argument('<candidate-run-id>', 'candidate run id, or `latest`')
    .action((baseRunId: string, candidateRunId: string, options: StoreOptions) =>
      submit(
        Effect.gen(function* () {
          const { compareLocalRuns } = yield* localRuns;

          const diff = yield* compareLocalRuns({
            onRepair: io.error,
            baseRunId,
            candidateRunId,
            project: options.project,
            storePath: options.store,
            workingDirectory,
          });

          if (diff.baseline_run_id === diff.candidate_run_id) {
            return yield* new TasdiqCliError(
              'cli_usage',
              `Both ids name the run ${diff.candidate_run_id}.`,
              {
                path: '<candidate-run-id>',
                hint: 'Pass two different runs. `tasdiq list runs` lists them.',
              },
            );
          }

          io.output(renderResult('diff', outputFormat(options), diff, renderRunComparison));
        }),
      ),
    );

  setCliCommandHelpMetadata(diffCommand, {
    examples: [
      'tasdiq diff 01ARZ3NDEKTSV4RRFFQ69G5FAA latest',
      'tasdiq diff 01ARZ3NDEKTSV4RRFFQ69G5FAA latest --output json',
    ],
  });
};

/** Registers `errors` and `help`, which describe the command line itself. */
const registerProtocolCommands = ({ io, program, submit }: CommandContext): void => {
  const help = program
    .command('help [command...]')
    .description('Show human or machine-readable help for a registered command path.')
    .addOption(commonOption(outputOption('help output format').default('human')))
    .action((commandPath: string[], options: ProtocolCommandOptions) =>
      submit(
        Effect.sync(() => {
          const command = findCommand(program, commandPath);

          io.output(
            renderResult('help', options.output, createCliHelp(command), () =>
              command.helpInformation().trimEnd(),
            ),
          );
        }),
      ),
    );

  setCliCommandHelpMetadata(help, {
    examples: ['tasdiq help --output json', 'tasdiq help test case import --output json'],
  });

  const errors = program
    .command('errors')
    .description('List stable CLI error identities, exit codes, and repairs.')
    .addOption(commonOption(outputOption('error catalog output format').default('human')))
    .action((options: ProtocolCommandOptions) =>
      submit(
        Effect.sync(() => {
          io.output(
            renderResult('errors', options.output, createCliErrorCatalog(), renderCliErrorCatalog),
          );
        }),
      ),
    );

  setCliCommandHelpMetadata(errors, {
    examples: ['tasdiq errors --output json'],
  });
};

export {
  registerDiffCommand,
  registerProtocolCommands,
  registerReportCommand,
  registerTraceCommands,
  registerWebCommand,
};
