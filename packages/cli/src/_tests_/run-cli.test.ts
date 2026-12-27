import { valueFromExit } from '@attest/local';
import * as Effect from 'effect/Effect';
import * as Cause from 'effect/Cause';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  parseWithSchemaSync,
  cliErrorCatalogSchema,
  cliHelpSchema,
  cliResultSchema,
  evalEventSchema,
  evalEventStreamSchema,
  type EvalFinalResultData,
} from '@attest/contracts';
import { StoreError } from '@attest/core';
import { LocalError } from '@attest/local';
import { EvalApplication } from '@attest/local/application';
import { openStore, withStoreScope } from '@attest/local/store';
import { runConfiguration } from '@attest/local/eval';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { runCli } from '../run-cli.js';
import {
  renderCliError,
  serializeCliError,
  type SerializedCliFailure,
} from '../errors/cli-error.js';

import {
  createFixtureProject,
  nonInteractive,
  runCommand,
  runJson,
  temporaryDirectory,
  type CliRun,
} from './support/cli-test-support.js';

/** Fails a release on the CLI's shared store owner and records when it ran. */
const failStoreRelease = (onRelease: () => void = () => {}) =>
  Effect.gen(function* () {
    const { owner } = yield* EvalApplication;
    yield* owner.register(
      Effect.sync(onRelease).pipe(
        Effect.andThen(
          Effect.fail(new StoreError('WRITE_FAILED', 'Injected store close failure.')),
        ),
      ),
    );
  });

/** One output call can print several lines. */
const humanLines = (output: readonly string[]): string[] => output.join('\n').split('\n');

/** Checks primary error identity across the three public output modes after a double failure. */
const expectPrimaryFailure = (
  run: CliRun,
  output: 'json' | 'human' | 'jsonl',
  failure: SerializedCliFailure,
): void => {
  expect(run.exitCode).toBe(failure.exitCode);
  const errors = run.errors.filter((line) => !line.startsWith('Warning:'));

  if (output === 'human') {
    expect(errors).toEqual([renderCliError(failure.error)]);
    expect(humanLines(run.output).filter((line) => line.startsWith('Result:'))).toEqual([
      `Result: ERROR (exit ${failure.exitCode})`,
    ]);
  } else {
    expect(errors).toEqual([]);

    const result =
      output === 'json'
        ? parseWithSchemaSync(cliResultSchema, JSON.parse(run.output[0]!))
        : parseWithSchemaSync(
            evalEventStreamSchema,
            run.output.map((line) => parseWithSchemaSync(evalEventSchema, JSON.parse(line))),
          ).at(-1)?.data;

    if (output === 'json') expect(run.output).toHaveLength(1);
    expect(JSON.stringify(result)).toContain(JSON.stringify(failure.error));
    expect(run.output.filter((line) => line.includes('"event":"result"'))).toHaveLength(
      output === 'jsonl' ? 1 : 0,
    );
  }
};

describe('runCli', () => {
  it('reports a mutation cancelled while reading its request from stdin', async () => {
    const root = await createFixtureProject();

    const result = await runJson(root, ['agent', 'add', '--from-json', '-'], {
      interaction: {
        readStdin: () => Promise.reject(new DOMException('Input cancelled.', 'AbortError')),
      },
    });

    expect(result.exitCode).toBe(130);
    expect(result.document).toMatchObject({ ok: false, error: { code: 'cancelled' } });
  });

  it.each(['json', 'human', 'jsonl'] as const)(
    'keeps the admission failure when the shared store also fails to close in %s mode',
    async (output) => {
      const root = await createFixtureProject();
      await mkdir(join(root, '.attest'), { recursive: true });
      await writeFile(join(root, '.attest', 'eval-runs'), 'not a directory');
      let primary: SerializedCliFailure | undefined;

      const result = await runCommand(root, ['eval', 'run', 'refund', '--output', output], {
        services: {
          eval: {
            runConfiguration: (request, options) =>
              failStoreRelease().pipe(
                Effect.andThen(runConfiguration(request, options)),
                Effect.tapCause((cause) =>
                  Effect.sync(() => {
                    primary = serializeCliError(Cause.squash(cause));
                  }),
                ),
              ),
          },
        },
      });

      expect(primary?.error.message).toBe('The eval cancellation registry is unsafe.');
      expectPrimaryFailure(result, output, primary!);
    },
  );

  it.each(['json', 'human', 'jsonl'] as const)(
    'keeps the terminal run failure when the shared store also fails to close in %s mode',
    async (output) => {
      const root = await createFixtureProject();
      let primary: EvalFinalResultData | undefined;

      const result = await runCommand(root, ['eval', 'run', 'refund', '--output', output], {
        services: {
          eval: {
            runConfiguration: (request, options) =>
              failStoreRelease().pipe(
                Effect.andThen(runConfiguration(request, options)),
                Effect.map((source) =>
                  (async function* () {
                    for await (const event of source) {
                      if (event.event === 'result') primary = event.data;
                      yield event;
                    }
                  })(),
                ),
              ),
          },
        },
      });

      expect(primary?.exit_code).toBe(4);

      if (primary === undefined || primary.result.ok) throw new Error('Expected a failed eval.');
      expectPrimaryFailure(result, output, { exitCode: 4, error: primary.result.error });
    },
  );

  it.each(['typed', 'defect'] as const)(
    'keeps the original catalogued %s failure and exit when shared store cleanup fails',
    async (kind) => {
      const root = await createFixtureProject();

      const error =
        kind === 'typed'
          ? new LocalError('project_invalid', 'Original project validation failure.', {
              path: 'original.json',
            })
          : new TypeError('Original command defect.');

      const result = await runCommand(root, ['eval', 'run', 'refund', '--output', 'json'], {
        services: {
          eval: {
            runConfiguration: (request, options) =>
              failStoreRelease().pipe(
                Effect.andThen(runConfiguration(request, options)),
                Effect.flatMap(() =>
                  error instanceof LocalError ? Effect.fail(error) : Effect.die(error),
                ),
              ),
          },
        },
      });

      expectPrimaryFailure(result, 'json', serializeCliError(error));
    },
  );

  it.each([
    ['json', false],
    ['human', false],
    ['human', true],
    ['jsonl', false],
  ] as const)(
    'warns without replacing the run result in %s mode with watch=%s',
    async (output, watch) => {
      const root = await createFixtureProject({
        kind: 'http',
        lifecycle: 'external',
        response_mode: 'attest_envelope',
        request: { url: 'https://agent.example/invoke', method: 'POST' },
        extraction: { result_pointer: '' },
      });

      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          Response.json({ protocol: 'attest.agent-invocation', output: 'expected' }),
        );

      onTestFinished(() => {
        fetch.mockRestore();
      });

      let released = false;
      let completed = false;

      const lines: string[] = [];
      const errors: string[] = [];

      const exitCode = await runCli(
        [
          'eval',
          'run',
          'refund',
          '--sample',
          '1',
          '--output',
          output,
          ...(watch ? ['--watch'] : []),
        ],
        {
          workingDirectory: root,
          interaction: nonInteractive(),
          io: { output: (line) => lines.push(line), error: (line) => errors.push(line) },
          services: {
            eval: {
              runConfiguration: (request, options) =>
                failStoreRelease(() => {
                  released = true;
                }).pipe(
                  Effect.andThen(runConfiguration(request, options)),
                  Effect.map((source) =>
                    (async function* () {
                      for await (const event of source) {
                        if (event.event === 'run_completed') {
                          expect(event.data.summary.passed_cases).toBe(1);

                          // Progress reaches the caller before shared-store release begins.
                          if (watch || output === 'jsonl') expect(lines.length).toBeGreaterThan(0);

                          expect(released).toBe(false);
                          completed = true;
                        }

                        yield event;
                      }
                    })(),
                  ),
                ),
            },
          },
        },
      );

      const result = { exitCode, output: lines, errors };

      expect(completed).toBe(true);
      expect(released).toBe(true);
      expect(result.exitCode).toBe(0);
      expect([...result.output, ...result.errors].join('\n')).not.toContain('LocalError:');

      if (output === 'human') {
        const printed = humanLines(result.output);
        expect(printed.at(-1)).toBe('Result: PASS (exit 0)');
        expect(printed.filter((line) => line.startsWith('Result:'))).toHaveLength(1);

        if (!watch) expect(result.output).toHaveLength(1);
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0]).toContain('Warning:');
      } else {
        expect(result.errors).toEqual([
          'Warning: Attest could not confirm that the run store closed cleanly.',
        ]);

        const documents = result.output.map((line) =>
          output === 'json'
            ? parseWithSchemaSync(cliResultSchema, JSON.parse(line))
            : parseWithSchemaSync(evalEventSchema, JSON.parse(line)),
        );

        if (output === 'json') {
          expect(documents).toHaveLength(1);
          expect(documents[0]).toMatchObject({
            ok: true,
            result: { sampled_cases: [{ test_id: 'refund' }] },
          });
        } else {
          const events = parseWithSchemaSync(evalEventStreamSchema, documents);
          expect(events.filter((event) => event.event === 'result')).toHaveLength(1);
          expect(events.at(-1)).toMatchObject({
            event: 'result',
            data: { exit_code: 0, result: { ok: true } },
          });
        }
      }
    },
  );

  it.each(['json', 'human'])(
    'reports an eval admission failure once with its catalogued exit in %s mode',
    async (output) => {
      const root = await createFixtureProject();
      await mkdir(join(root, '.attest'), { recursive: true });
      await writeFile(join(root, '.attest', 'eval-runs'), 'not a directory');

      const result = await runCommand(root, ['eval', 'run', 'refund', '--output', output]);

      expect(result.exitCode).toBe(4);

      expect(result.errors[0]).toContain('Warning: Could not repair run history');
      const diagnostics = result.errors.slice(1);

      if (output === 'json') {
        expect(diagnostics).toEqual([]);
        expect(result.output).toHaveLength(1);
        expect(JSON.parse(result.output[0]!)).toMatchObject({
          ok: false,
          error: { code: 'run_failed' },
        });
      } else {
        expect(result.output).toEqual(['Result: ERROR (exit 4)']);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]).toContain('run_failed');
      }
    },
  );

  it('renders help without terminating the caller', async () => {
    const help = await runCommand(process.cwd(), ['--help']);

    expect(help.exitCode).toBe(0);
    const text = [...help.output, ...help.errors].join('');
    expect(text).toContain('eval');
    expect(text).not.toContain('\n  run [options]');
  });

  it('emits one complete deterministic JSON help document', async () => {
    const help = await runJson(process.cwd(), ['help', 'trace', 'convert']);
    const repeated = await runJson(process.cwd(), ['help', 'trace', 'convert']);

    expect(help.exitCode).toBe(0);
    expect(repeated.output).toEqual(help.output);
    expect(help.document).toMatchObject({ ok: true, command: 'help', warnings: [] });

    if (!help.document.ok) throw new Error('Expected help success.');
    const { command } = parseWithSchemaSync(cliHelpSchema, help.document.result);

    expect(command).toMatchObject({
      path: ['trace', 'convert'],
      usage: 'attest trace convert [options] <input>',
      arguments: [{ name: 'input', required: true, variadic: false }],
      alias_for: null,
    });
    expect(
      command.options.map(({ name, value_name, required, repeatable }) => ({
        name,
        value_name,
        required,
        repeatable,
      })),
    ).toEqual([
      { name: 'trace-id', value_name: 'trace-id', required: false, repeatable: false },
      { name: 'output', value_name: 'path', required: false, repeatable: false },
      { name: 'force', value_name: null, required: false, repeatable: false },
    ]);
  });

  it('returns one structured usage failure for an unknown JSON help path', async () => {
    const help = await runJson(process.cwd(), ['help', 'unknown']);

    expect(help.exitCode).toBe(2);
    expect(help.document).toEqual({
      schema: 'attest.cli-result',
      ok: false,
      command: 'help',
      error: {
        code: 'cli_usage',
        message: 'Unknown help path: unknown.',
        path: 'unknown',
        hint: 'Run `attest help --output json` to inspect registered command paths.',
        retryable: false,
      },
    });
  });

  it('exposes the same stable error registry through one JSON result', async () => {
    const errors = await runJson(process.cwd(), ['errors']);

    expect(errors.exitCode).toBe(0);
    expect(errors.document).toMatchObject({ ok: true, command: 'errors' });

    if (!errors.document.ok) throw new Error('Expected the errors command to succeed.');
    const catalog = parseWithSchemaSync(cliErrorCatalogSchema, errors.document.result);
    expect(catalog.errors.find(({ code }) => code === 'cli_usage')).toMatchObject({
      exit_code: 2,
      retryable: false,
    });
    expect(catalog.errors.find(({ code }) => code === 'project_changed')).toMatchObject({
      exit_code: 3,
      retryable: true,
    });
    expect(catalog.errors.find(({ code }) => code === 'cancelled')).toMatchObject({
      exit_code: 130,
      retryable: true,
    });
  });

  it('uses exit code 2 for Commander usage errors', async () => {
    const unknown = await runCommand(process.cwd(), ['not-a-command']);

    expect(unknown.exitCode).toBe(2);
    expect(unknown.output).toEqual([]);
    expect(unknown.errors.join('')).toContain("unknown command 'not-a-command'");
  });

  it.each([
    ['unknown-command', '--output', 'json'],
    ['project', 'unknown-command', '--output', 'json'],
    ['agent', 'unknown-command', '--output=json'],
    ['agent', 'unknown-command', '--output', 'jsonl'],
    ['--output', 'json', 'schema', 'unknown-command'],
  ])('keeps unknown command failures machine-readable for %j', async (...args) => {
    const output: string[] = [];
    const errors: string[] = [];

    const exitCode = await runCli(args, {
      io: { output: (message) => output.push(message), error: (message) => errors.push(message) },
    });

    expect(exitCode).toBe(2);
    expect(errors).toEqual([]);
    expect(output).toHaveLength(1);
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(output[0]!))).toMatchObject({
      ok: false,
      error: { code: 'cli_usage', retryable: false },
    });
  });

  it.each([
    ['unknown-command', '--project', '--output=json'],
    ['--project', '--output=json', 'schema', 'list', '--bad'],
    ['unknown-command', '--', '--output', 'json'],
  ])('respects option values and the terminator during output recovery for %j', async (...argv) => {
    const result = await runCommand(process.cwd(), argv);

    expect(result.exitCode).toBe(2);
    expect(result.output).toEqual([]);
    expect(result.errors.join('')).toContain(
      argv.includes('--bad') ? "unknown option '--bad'" : "unknown command 'unknown-command'",
    );
  });

  it('wraps JSONL parser failures in one terminal event', async () => {
    const output: string[] = [];
    const errors: string[] = [];

    const exitCode = await runCli(['eval', 'run', '--unknown', '--output', 'jsonl'], {
      io: { output: (message) => output.push(message), error: (message) => errors.push(message) },
    });

    expect(exitCode).toBe(2);
    expect(errors).toEqual([]);

    const stream = parseWithSchemaSync(
      evalEventStreamSchema,
      output.map((line) => parseWithSchemaSync(evalEventSchema, JSON.parse(line))),
    );

    expect(stream).toHaveLength(1);
    expect(stream[0]).toMatchObject({
      event: 'result',
      sequence: 0,
      data: { exit_code: 2, result: { ok: false, error: { code: 'cli_usage' } } },
    });
  });

  it('returns an actionable project discovery error', async () => {
    const directory = await temporaryDirectory('attest-cli-command-');
    const run = await runCommand(directory, ['eval', 'run', 'smoke']);

    expect(run.exitCode).toBe(1);
    expect(run.errors.join('\n')).toContain('project_not_found');
  });

  it('keeps trace, report, and diff output flags off the root --output', async () => {
    const directory = await temporaryDirectory('attest-cli-output-');
    const traceId = '00112233445566778899aabbccddeeff';
    await writeFile(
      join(directory, 'trace.json'),
      JSON.stringify({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId,
                    spanId: '0011223344556677',
                    parentSpanId: '',
                    name: 'agent.run',
                    startTimeUnixNano: '1786059000000000000',
                    endTimeUnixNano: '1786059001000000000',
                    status: { code: 1 },
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    const rootOutput = await runCommand(directory, [
      '--output',
      'json',
      'trace',
      'convert',
      'trace.json',
    ]);

    expect(rootOutput.exitCode).toBe(0);
    expect(JSON.parse(rootOutput.output.at(-1) ?? '')).toMatchObject({ trace_id: traceId });
    await expect(readFile(join(directory, 'json'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const fileOutput = await runCommand(directory, [
      'trace',
      'convert',
      'trace.json',
      '--output',
      'converted.json',
    ]);

    expect(fileOutput.exitCode).toBe(0);
    expect(fileOutput.output.join('')).toContain('converted.json');
    expect(JSON.parse(await readFile(join(directory, 'converted.json'), 'utf8'))).toMatchObject({
      trace_id: traceId,
    });

    await mkdir(join(directory, '.attest'));
    const storePath = join(directory, '.attest', 'runs.db');

    const { first, second } = valueFromExit(
      await Effect.runPromiseExit(
        withStoreScope((owner) =>
          Effect.gen(function* () {
            const store = yield* openStore(storePath, owner);

            const first = yield* store.runs.createRun({
              schemaId: 'attest.project',
              configHash: 'first',
              configJson: '{}',
            });

            yield* store.runs.finalizeRun(first.id, 'completed');

            const second = yield* store.runs.createRun({
              schemaId: 'attest.project',
              configHash: 'second',
              configJson: '{}',
            });

            yield* store.runs.finalizeRun(second.id, 'completed');

            return { first, second };
          }),
        ),
      ),
    );

    const rootReport = await runCommand(directory, [
      '--output',
      'json',
      'report',
      first.id,
      '--store',
      storePath,
    ]);

    expect(rootReport.exitCode).toBe(0);
    expect(JSON.parse(rootReport.output.join(''))).toMatchObject({
      command: 'report',
      result: { run_id: first.id, case_count: 0 },
    });
    expect(rootReport.output.join('')).toContain(`${first.id}.html`);
    await expect(readFile(join(directory, 'json'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const absoluteReportPath = join(directory, 'report.json');

    // On macOS this pairs a /var-authored destination with its /private/var project alias.
    const report = await runCommand(await realpath(directory), [
      'report',
      first.id,
      '--store',
      storePath,
      '--html',
      absoluteReportPath,
    ]);

    expect(report.exitCode).toBe(0);
    expect(report.output.join('')).toContain('report.json');
    expect(await readFile(absoluteReportPath, 'utf8')).toContain('<!doctype html>');

    const diff = await runCommand(directory, [
      'diff',
      first.id,
      'latest',
      '--store',
      storePath,
      '--output',
      'json',
    ]);

    expect(diff.exitCode).toBe(0);
    expect(JSON.parse(diff.output[0] ?? '')).toMatchObject({
      command: 'diff',
      result: { summary: { baseRunId: first.id, candidateRunId: second.id } },
    });
  });

  it('retrieves the schema id advertised by JSON help from the generated registry', async () => {
    const listed = await runJson(process.cwd(), ['schema', 'list']);
    expect(listed.exitCode).toBe(0);
    expect(listed.document).toMatchObject({
      ok: true,
      command: 'schema.list',
    });
    expect(listed.document).toHaveProperty(
      'result.items',
      expect.arrayContaining([{ file: 'command-request.json', id: 'attest.command-request' }]),
    );

    const printed = await runJson(process.cwd(), ['schema', 'print', 'attest.command-request']);
    expect(printed.exitCode).toBe(0);
    expect(printed.document).toMatchObject({
      ok: true,
      command: 'schema.print',
      result: {
        file: 'command-request.json',
        id: 'attest.command-request',
        schema: { $schema: 'https://json-schema.org/draft/2020-12/schema' },
      },
    });
    const missing = await runJson(process.cwd(), ['schema', 'print', 'missing']);
    expect(missing.exitCode).toBe(1);
    expect(missing.document).toMatchObject({
      command: 'schema.print',
      error: { code: 'resource_not_found' },
    });
  });

  it('advertises positional common options without changing command-specific semantics', async () => {
    const help = await runJson(process.cwd(), ['help']);

    if (!help.document.ok) throw new Error('Expected help success.');
    const { command } = parseWithSchemaSync(cliHelpSchema, help.document.result);

    expect(command.options.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['output', 'project', 'non-interactive']),
    );

    const subcommands = new Map(
      command.subcommands.map((subcommand) => [subcommand.name, subcommand]),
    );

    expect(subcommands.has('run')).toBe(false);
    expect(subcommands.has('eval')).toBe(true);
    expect(subcommands.get('diff')?.options.map(({ name }) => name)).toContain('output');
    expect(subcommands.get('report')?.options.map(({ name }) => name)).toContain('output');
    expect(subcommands.get('trace')?.options.map(({ name }) => name)).not.toContain('output');
  });
});
