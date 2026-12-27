import * as Effect from 'effect/Effect';
import type { Command } from 'commander';
import type {
  RunViewCommandOptions,
  ViewScope,
  RunReportCommandOptions,
  RunTraceConvertCommandOptions,
} from '@attest/local/runs';

import { AttestCliError } from '../errors/cli-error.js';
import { createCliErrorCatalog, renderCliErrorCatalog } from '../errors/error-catalog.js';
import { createCliHelp, renderCliHelp, setCliCommandHelpMetadata } from '../help/command-help.js';
import { renderDiffSummary } from '../output/render-output.js';
import { openBrowser } from '../view/open-browser.js';
import { commonOption, outputOption } from './shared/cli-options.js';
import type { CommandContext } from './shared/command-context.js';
import { renderResult } from './shared/command-result.js';
import { localRuns } from './shared/local-modules.js';

type DiffCommandOptions = {
  output: 'human' | 'json';
  store?: string;
};

type ViewCommandOptions = Required<Pick<RunViewCommandOptions, 'port'>> & {
  all?: boolean;
  open: boolean;
  store?: string;
};

type ReportCommandOptions = Pick<RunReportCommandOptions, 'force'> & {
  html?: RunReportCommandOptions['outputPath'];
  output: 'human' | 'json';
  store: string;
};

type TraceConvertCommandOptions = Pick<RunTraceConvertCommandOptions, 'force' | 'traceId'> & {
  output?: RunTraceConvertCommandOptions['outputPath'];
};

type ProtocolCommandOptions = {
  output: 'human' | 'json';
};

const parsePort = (value: string): number => {
  const port = Number(value);

  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new AttestCliError('cli_usage', 'Web port must be an integer from 0 to 65535.', {
      path: '--port',
      hint: 'Pass an integer from 0 to 65535.',
    });
  }

  return port;
};

/** `--all` serves the registry; otherwise the project store, `.attest/runs.db` by default. */
const viewScope = (options: ViewCommandOptions, registryPath: string): ViewScope => {
  if (options.all !== true) return { kind: 'store', storePath: options.store };

  if (options.store !== undefined) {
    throw new AttestCliError(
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

/** Registers the run-store, trace, and protocol commands that sit directly under the root. */
const registerRootCommands = ({
  io,
  program,
  registryPath,
  signal,
  submit,
  workingDirectory,
}: CommandContext): void => {
  program
    .command('web')
    .description('Open the local dashboard over the project run store or every registered project.')
    .option('--store <path>', 'SQLite run store path (default: .attest/runs.db)')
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
                process.env.PORTLESS_URL === 'http://attest.localhost'
                  ? 'http://attest.localhost/'
                  : url;

              io.output(`Attest web: ${address}\nPress Ctrl+C to stop.`);

              if (options.open) await openBrowser(address);
            },
            port: options.port,
            scope: viewScope(options, registryPath),
            signal,
            workingDirectory,
          }).pipe(
            Effect.mapError((error) =>
              'code' in error && error.code === 'EADDRINUSE'
                ? new AttestCliError('web_port_in_use', `Port ${options.port} is already in use.`, {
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

  const report = program
    .command('report')
    .description('Write a self-contained HTML report for one persisted run.')
    .argument('<run-id>', 'run id to export, or `latest`')
    .option('--store <path>', 'SQLite run store path', '.attest/runs.db')
    .option('--html <path>', 'HTML file to write (default: attest-report-<run-id>.html)')
    .option('--force', 'replace an existing report')
    .addOption(commonOption(outputOption().default('human')))
    .action((runId: string, options: ReportCommandOptions) =>
      submit(
        Effect.gen(function* () {
          const { runReportCommand } = yield* localRuns;

          const result = yield* runReportCommand({
            onRepair: io.error,
            allowExternalOutput: options.html !== undefined,
            force: options.force,
            outputPath: options.html,
            runId,
            storePath: options.store,
            workingDirectory,
          });

          io.output(
            renderResult(
              'report',
              options.output,
              {
                run_id: result.runId,
                html_path: result.outputPath,
                case_count: result.caseCount,
                total_case_count: result.totalCaseCount,
              },
              ({ case_count, html_path }) => `Wrote ${case_count}-case report to ${html_path}`,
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
    examples: ['attest report latest --html artifacts/run.html --output json'],
    options: { output: { implies: ['non-interactive'] } },
  });

  program
    .command('trace')
    .description('Convert and inspect trace data.')
    .command('convert')
    .description('Convert OTLP JSON or JSONL exports to attest.trace JSON.')
    .argument('<input>', 'OTLP JSON or JSONL input path')
    .option('--trace-id <trace-id>', 'trace id to select from a multi-trace export')
    .option('-o, --output <path>', 'Attest trace output path')
    .option('--force', 'replace an existing output file')
    .action((inputPath: string, options: TraceConvertCommandOptions) =>
      submit(
        Effect.gen(function* () {
          const { runTraceConvertCommand } = yield* localRuns;

          const result = yield* runTraceConvertCommand({
            force: options.force,
            inputPath,
            outputPath: options.output,
            traceId: options.traceId,
            workingDirectory,
          });

          for (const warning of result.warnings) io.error(`Warning: ${warning}`);

          io.output(
            result.outputPath === undefined
              ? result.json
              : `Wrote ${result.spanCount}-span trace ${result.traceId} to ${result.outputPath}`,
          );
        }),
      ),
    );

  const diffCommand = program
    .command('diff')
    .description('Compare two persisted runs.')
    .argument('<base-run-id>', 'baseline run id, or `latest`')
    .argument('<candidate-run-id>', 'candidate run id, or `latest`')
    .option('--store <path>', 'SQLite run store path', '.attest/runs.db')
    .addOption(commonOption(outputOption().default('human')))
    .action((baseRunId: string, candidateRunId: string, options: DiffCommandOptions) =>
      submit(
        Effect.gen(function* () {
          const { compareLocalRuns } = yield* localRuns;

          const diff = yield* compareLocalRuns({
            onRepair: io.error,
            baseRunId,
            candidateRunId,
            storePath: options.store,
            workingDirectory,
          });

          io.output(renderResult('diff', options.output, diff, renderDiffSummary));
        }),
      ),
    );

  setCliCommandHelpMetadata(diffCommand, {
    examples: ['attest diff <base-run-id> latest --output json'],
    options: { output: { implies: ['non-interactive'] } },
  });

  const help = program
    .command('help [command...]')
    .description('Show human or machine-readable help for a registered command path.')
    .addOption(commonOption(outputOption('help output format').default('human')))
    .action((commandPath: string[], options: ProtocolCommandOptions) =>
      submit(
        Effect.sync(() => {
          io.output(
            renderResult(
              'help',
              options.output,
              createCliHelp(program, commandPath),
              renderCliHelp,
            ),
          );
        }),
      ),
    );

  setCliCommandHelpMetadata(help, {
    examples: ['attest help test case import --output json'],
    options: { output: { implies: ['non-interactive'] } },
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
    examples: ['attest errors --output json'],
    options: { output: { implies: ['non-interactive'] } },
  });
};

export { registerRootCommands };
