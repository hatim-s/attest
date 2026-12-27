import { valueFromExit } from '@tasdiq/local';
import * as Effect from 'effect/Effect';
import * as Cause from 'effect/Cause';
import {
  copyFile,
  link,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import {
  parseWithSchemaSync,
  cliErrorCatalogSchema,
  cliResultSchema,
  evalEventSchema,
  evalEventStreamSchema,
  type EvalFinalResultData,
  type JsonValue,
} from '@tasdiq/contracts';
import { StoreError } from '@tasdiq/core';
import { LocalError } from '@tasdiq/local';
import { EvalApplication } from '@tasdiq/local/application';
import { openStore, withStoreScope } from '@tasdiq/local/store';
import { runConfiguration } from '@tasdiq/local/eval';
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
  runHelp,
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

/** Has the shape of a real key, and is put together here so that no scanner takes it for one. */
const SECRET = `sk-proj-${'Secret12'.repeat(4)}`;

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
      await mkdir(join(root, '.tasdiq'), { recursive: true });
      await writeFile(join(root, '.tasdiq', 'eval-runs'), 'not a directory');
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
              file: 'original.json',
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
        response_mode: 'tasdiq_envelope',
        request: { url: 'https://agent.example/invoke', method: 'POST' },
        extraction: { result_pointer: '' },
      });

      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          Response.json({ protocol: 'tasdiq.agent-invocation', output: 'expected' }),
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
          'Warning: Tasdiq could not confirm that the run store closed cleanly.',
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
      await mkdir(join(root, '.tasdiq'), { recursive: true });
      await writeFile(join(root, '.tasdiq', 'eval-runs'), 'not a directory');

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

  it('describes one command and says nothing about what it lacks', async () => {
    const help = await runJson(process.cwd(), ['help', 'trace', 'convert']);
    const flag = await runJson(process.cwd(), ['trace', 'convert', '--help']);
    expect(help.exitCode).toBe(0);
    expect(flag.output).toEqual(help.output);

    const { command, common_options } = await runHelp(process.cwd(), ['trace', 'convert']);

    expect(command).toEqual({
      path: ['trace', 'convert'],
      usage: 'tasdiq trace convert [options] <input>',
      summary: 'Convert OTLP JSON or JSONL exports to tasdiq.trace JSON.',
      arguments: [{ usage: '<input>', description: 'OTLP JSON or JSONL input path' }],
      options: [
        {
          flags: '--trace-id <trace-id>',
          description: 'trace id to select from a multi-trace export',
        },
        {
          flags: '--output-file <path>',
          description: 'trace file to write; without it the trace goes to stdout',
        },
        { flags: '--force', description: 'replace an existing output file' },
      ],
      examples: ['tasdiq trace convert export.json --output-file trace.json'],
    });
    // It reads no project and asks nothing.
    expect(common_options?.map(({ flags }) => flags)).toEqual(['--output <format>']);

    const refused = await runJson(process.cwd(), ['--project', '.', 'trace', 'convert', 'x.json']);
    expect(refused.exitCode).toBe(2);
    expect(refused.document).toMatchObject({ error: { code: 'cli_usage', path: '--project' } });
  });

  it('lists every command within 10 KB, and gives each one an example', async () => {
    const index = await runJson(process.cwd(), ['help']);
    const { command, commands = [], options } = await runHelp(process.cwd(), []);

    expect(Buffer.byteLength(index.output.join(''))).toBeLessThan(10_000);
    expect(command.path).toEqual([]);
    expect([...options.keys()]).toEqual(expect.arrayContaining(['output', 'project', 'dry-run']));
    expect(commands.map(({ usage }) => usage)).toContain('tasdiq eval run [options] [test-id...]');

    expect([...new Set(commands.map(({ usage }) => usage.split(' ')[1]))]).toEqual([
      ...['project', 'init', 'agent', 'metric', 'test', 'eval'],
      ...['list', 'show', 'diff', 'report', 'web'],
      ...['trace', 'cloud', 'schema', 'help', 'errors'],
    ]);

    for (const { usage } of commands) {
      const path = usage.split(' ').slice(1);
      const end = path.findIndex((word) => /^[[<]/u.test(word));
      const help = await runHelp(process.cwd(), end === -1 ? path : path.slice(0, end));
      expect(help.command.examples?.length, usage).toBeGreaterThan(0);
    }
  });

  it('answers --version in the JSON envelope', async () => {
    const version = await runJson(process.cwd(), ['--version']);
    expect(version.document).toMatchObject({ ok: true, command: 'version' });
  });

  it.each([
    [['list', 'agents'], ['list']],
    [['show', 'case', 'refund'], ['show']],
    [['test add'], ['test', 'add']],
    [
      ['test', 'case', 'import', 'smoke', 'cases.csv'],
      ['test', 'case', 'import'],
    ],
  ])('finds the command in `tasdiq help` with %j', async (words, path) => {
    expect((await runHelp(process.cwd(), words)).command.path).toEqual(path);
  });

  it('returns one structured usage failure for an unknown JSON help path', async () => {
    const help = await runJson(process.cwd(), ['help', 'unknown']);

    expect(help.exitCode).toBe(2);
    expect(help.document).toHaveProperty('error.hint', expect.stringContaining('`tasdiq help`'));
    expect(help.document).toMatchObject({
      ok: false,
      command: 'help',
      error: {
        code: 'cli_usage',
        message: 'There is no command `tasdiq unknown`.',
        path: '<command>',
        retryable: false,
        details: { unknown: 'unknown', suggestions: [] },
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
    [['test', 'run', 'smoke'], 'Did you mean `tasdiq eval run`'],
    [['list', 'cases'], '`tasdiq test case list`'],
    [['help', 'list', 'cases'], '`tasdiq test case list`'],
    [['list', 'projects'], '`tasdiq project list`'],
    [['agent', 'list'], '`tasdiq list agents`'],
    [['test', 'show', 'smoke'], '`tasdiq show test smoke`'],
    [['help', 'test', 'show', 'it is'], "`tasdiq show test 'it is'`"],
    [['dataset', 'list'], '`tasdiq list datasets`'],
    [['run', 'show', 'latest', '--cases', 'all'], '`tasdiq show run latest`'],
    [['eval', 'run', '--out', 'json'], '`--output <format>`'],
    [['report', 'latest', '--html', 'x.html'], '`--output-file <path>`'],
    [['report', 'latest', '--output', 'x.html'], '`--output-file <path>`'],
    [
      ['test', 'case', 'import', 'smoke', 'x.csv', '--map', 'Question=input'],
      'Write --map input=Question.',
    ],
  ])('names the command or value meant by %j', async (argv, hint) => {
    const result = await runCommand(process.cwd(), argv);

    expect(result.exitCode).toBe(2);
    expect(result.errors.join('')).toContain(hint);
  });

  it('says in a few words how to repair the schema or command of a request', async () => {
    const root = await createFixtureProject();
    const request = { schema: 'tasdiq.command-request', command: 'eval.rnu', test_ids: ['refund'] };

    const reject = async (document: JsonValue) => {
      const result = await runCommand(
        root,
        ['eval', 'run', '--from-json', '-', '--output', 'json'],
        { stdin: JSON.stringify(document) },
      );

      expect(result.exitCode).toBe(2);
      // The schema is a union of 28 requests, and none of them may leak into the answer.
      expect(result.output.join('').length).toBeLessThan(600);

      return parseWithSchemaSync(cliResultSchema, JSON.parse(result.output.join('')));
    };

    expect(await reject(request)).toMatchObject({
      error: {
        message: '`command` in the command request is "eval.rnu".',
        path: '/command',
        hint: 'Set `command` to `eval.run`. `tasdiq help` lists every command, and each one reads its own request.',
      },
    });
    // The name of another real command needs the same repair.
    expect(await reject({ ...request, command: 'test.add' })).toMatchObject({
      error: { path: '/command' },
    });
    expect(await reject({ command: 'eval.run' })).toMatchObject({
      error: {
        message: '`schema` in the command request is missing.',
        path: '/schema',
        hint: 'Set `schema` to `tasdiq.command-request`.',
      },
    });
    expect(await reject([request])).toMatchObject({
      error: { message: 'The command request must be one JSON object.', path: '--from-json' },
    });
  });

  it.each([
    ['unknown-command', '--output', 'json'],
    ['project', 'unknown-command', '--output', 'json'],
    ['agent', 'unknown-command', '--output=json'],
    ['agent', 'unknown-command', '--output', 'jsonl'],
    ['--output', 'json', 'schema', 'unknown-command'],
    ['unknown-command', '--project', '--output=json'],
    ['list', 'runs', '--output', 'json', '--project'],
    ['show', 'cases', 'x', '--output', 'json'],
    ['show', 'case', 'x', '--run', '--output', 'json'],
    ['test', 'case', '--output', 'json'],
    ['--output', 'json', 'test', 'case'],
    ['--output=json', 'list', 'runs', '--output=human'],
    ['list', 'runs', '--output', 'human', '--output', 'json'],
    ['list', 'runs', '--output', 'json', '--output', 'yaml'],
    ['web', '--output', 'json', '--port', 'x'],
    ['eval', 'run', 'smoke', '--output', 'json', '--output', 'jsonl'],
    ['eval', 'run', 'smoke', '--output', 'jsonl', '--output', 'json'],
    ['--output=jsonl', 'eval', 'run', 'smoke', '--output', 'json'],
    ['--output', 'jsonl', 'list', 'runs'],
    ['--output', 'json'],
  ])('answers the usage error of %j with one JSON envelope', async (...args) => {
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
    ['--project=--output=json', 'schema', 'list', '--bad'],
    ['unknown-command', '--', '--output', 'json'],
  ])(
    'reads no output mode from an attached value or after the terminator for %j',
    async (...argv) => {
      const result = await runCommand(process.cwd(), argv);

      expect(result.exitCode).toBe(2);
      expect(result.output).toEqual([]);
      expect(result.errors.join('')).toContain(
        argv.includes('--bad') ? "unknown option '--bad'" : "unknown command 'unknown-command'",
      );
    },
  );

  it.each([
    [['report', 'latest', '--html', 'x.html'], '--html'],
    [['list', 'agents', '--output', 'yaml'], '--output'],
    [['show', 'agnt', 'x'], '<resource>'],
    [['eval', 'rnu'], '<command>'],
  ])('points at the wrong word of %j', async (argv, path) => {
    const { document } = await runJson(process.cwd(), argv);

    expect(document).toMatchObject({ error: { code: 'cli_usage', path } });
  });

  it('counts the extra arguments and says what the command takes', async () => {
    const run = (...argv: string[]) => runJson(process.cwd(), argv);

    expect((await run('agent', 'add', 'bot', 'one', 'two')).document).toMatchObject({
      error: {
        code: 'cli_usage',
        message: '`tasdiq agent add` takes 1 argument, <agent-id>. There are 2 extra arguments.',
      },
    });
    expect((await run('schema', 'list', 'one')).document).toMatchObject({
      error: { message: '`tasdiq schema list` takes no arguments. There is 1 extra argument.' },
    });
  });

  // A key or a URL with one is easy to paste in the wrong place, and CI keeps the error.
  it.each([
    ['agent', 'add', 'bot', SECRET],
    ['agent', 'add', 'bot', `--api-key=${SECRET}`],
    ['agent', 'add', 'bot', `--key=it's ${SECRET}`],
    ['agent', 'add', 'bot', `-p${SECRET}`],
    ['agent', 'test', 'bot', '--input', `--key=${SECRET}`],
    ['list', 'agents', '--output', SECRET],
    ['show', `it's=${SECRET}`],
    ['show', 'agent', SECRET],
    ['agent', 'show', SECRET],
    ['agent', `https://example.com/?key=${SECRET}`],
    ['help', SECRET],
    ['schema', 'show', SECRET],
    ['eval', 'run', 'faq', '--concurrency', SECRET],
  ])('repeats no secret from %j', async (...argv) => {
    const directory = await temporaryDirectory('tasdiq-cli-command-');
    const json = await runJson(directory, argv);
    const human = await runCommand(directory, argv);

    expect(json.exitCode).toBe(2);
    // An id suggestion would be in lowercase.
    expect(JSON.stringify(json.document).toLowerCase()).not.toContain(SECRET.toLowerCase());
    expect(human.errors.join('').toLowerCase()).not.toContain(SECRET.toLowerCase());
  });

  it('takes no value that starts with two dashes unless it is attached', async () => {
    const directory = await temporaryDirectory('tasdiq-cli-command-');
    const run = (input: string[]) => runJson(directory, ['agent', 'test', 'support', ...input]);
    const separate = await run(['--input', '--bogus']);

    expect(separate.document).toMatchObject({ error: { code: 'cli_usage', path: '--input' } });
    expect(separate.document).toHaveProperty(
      'error.hint',
      expect.stringContaining('write `--input=--bogus`'),
    );
    expect((await run(['--input=--bogus'])).document).toMatchObject({
      error: { code: 'project_not_found' },
    });
  });

  it('reads --output jsonl before the command too', async () => {
    const root = await createFixtureProject();
    const argv = ['--output', 'jsonl', 'eval', 'run', 'missing-test'];
    const result = await runCommand(root, argv);

    expect(result.output).toHaveLength(1);
    expect(parseWithSchemaSync(evalEventSchema, JSON.parse(result.output[0]!))).toMatchObject({
      event: 'result',
      data: { result: { error: { code: 'resource_not_found' } } },
    });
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
    const directory = await temporaryDirectory('tasdiq-cli-command-');
    const run = await runCommand(directory, ['eval', 'run', 'smoke']);

    expect(run.exitCode).toBe(2);
    expect(run.errors.join('\n')).toContain('project_not_found');
  });

  it('refuses to publish a report over a portable store or any of its file aliases', async () => {
    const root = await createFixtureProject();
    await mkdir(join(root, 'src'));
    await writeFile(
      join(root, 'src/agent.mjs'),
      'console.log(JSON.stringify({ protocol: "tasdiq.agent-invocation", output: "expected" }));',
    );
    expect((await runJson(root, ['eval', 'run', 'refund'])).exitCode).toBe(0);

    const directory = await temporaryDirectory('tasdiq-cli-portable-store-');
    const portable = join(directory, 'portable.db');
    await copyFile(join(root, '.tasdiq/runs.db'), portable);
    const original = await readFile(portable);
    await link(portable, join(directory, 'hard.db'));
    await symlink(portable, join(directory, 'link.db'));
    await symlink(directory, join(directory, 'alias'));

    const upper = await stat(join(directory, 'PORTABLE.DB')).then(
      () => ['PORTABLE.DB', 'PORTABLE.DB-WAL', 'PORTABLE.DB-SHM'],
      () => [],
    );

    for (const path of [
      './portable.db',
      'hard.db',
      'link.db',
      'alias/portable.db',
      'portable.db-wal',
      'portable.db-shm',
      ...upper,
    ]) {
      const result = await runJson(directory, [
        'report',
        'latest',
        '--store',
        'portable.db',
        '--output-file',
        path,
        '--force',
      ]);

      expect(result.document, path).toMatchObject({
        ok: false,
        error: { code: 'output_path_invalid', path: '--output-file' },
      });
    }

    const junit = join(directory, 'junit.xml');
    await link(join(root, '.tasdiq/runs.db'), junit);
    // Nothing ran, so this is wrong input and not a failed run.
    expect(await runJson(root, ['eval', 'run', 'refund', '--junit', junit])).toMatchObject({
      exitCode: 2,
      document: { ok: false, error: { code: 'output_path_invalid', path: '--junit' } },
    });

    expect(await readFile(portable)).toEqual(original);
    expect((await readdir(directory)).toSorted()).toEqual([
      'alias',
      'hard.db',
      'junit.xml',
      'link.db',
      'portable.db',
    ]);
  });

  it('reads the format from --output and the file from --output-file in trace, report, and diff', async () => {
    const directory = await temporaryDirectory('tasdiq-cli-output-');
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
                    droppedAttributesCount: 2,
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
    expect(JSON.parse(rootOutput.output.join(''))).toMatchObject({
      command: 'trace.convert',
      result: { trace_id: traceId, span_count: 1, trace: { trace_id: traceId } },
      warnings: [
        {
          code: 'trace_attributes_skipped',
          message: 'Span 0011223344556677: exporter dropped 2 attributes.',
        },
      ],
    });
    expect(rootOutput.errors).toEqual([]);

    const sameTrace = await runJson(directory, [
      'trace',
      'convert',
      'trace.json',
      '--output-file',
      'trace.json',
      '--force',
    ]);

    expect(sameTrace.document).toMatchObject({
      ok: false,
      error: { code: 'output_path_invalid', path: '--output-file' },
    });

    await expect(readFile(join(directory, 'json'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const fileOutput = await runCommand(directory, [
      'trace',
      'convert',
      'trace.json',
      '--output-file',
      'converted.json',
    ]);

    expect(fileOutput.exitCode).toBe(0);
    expect(fileOutput.output.join('')).toContain('converted.json');
    expect(fileOutput.errors.join('')).toContain('Warning: Span 0011223344556677: exporter');
    expect(JSON.parse(await readFile(join(directory, 'converted.json'), 'utf8'))).toMatchObject({
      trace_id: traceId,
    });

    await mkdir(join(directory, '.tasdiq'));
    const storePath = join(directory, '.tasdiq', 'runs.db');

    const { first, second } = valueFromExit(
      await Effect.runPromiseExit(
        withStoreScope((owner) =>
          Effect.gen(function* () {
            const store = yield* openStore(storePath, owner);

            const first = yield* store.runs.createRun({
              schemaId: 'tasdiq.project',
              configHash: 'first',
              configJson: '{}',
            });

            yield* store.runs.finalizeRun(first.id, 'completed');

            const second = yield* store.runs.createRun({
              schemaId: 'tasdiq.project',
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
      result: { run_id: first.id, total_cases: 0, omitted_cases: 0 },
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
      '--output-file',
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
      result: { baseline_run_id: first.id, candidate_run_id: second.id, cases: [] },
    });
  });

  it.each([
    { argv: ['show', 'run', 'latest'], path: '<id>' },
    { argv: ['report', 'latest'], path: '<run-id>' },
    { argv: ['diff', 'latest', 'latest'], path: '<baseline-run-id>' },
    { argv: ['eval', 'cancel', 'latest'], path: '<run-id>' },
  ])('finds the project from a subfolder and says how to get a first run: $argv', async (call) => {
    const root = await createFixtureProject();
    const subfolder = join(root, 'src');
    await mkdir(subfolder);
    const run = await runJson(subfolder, call.argv);

    expect(run.document).toMatchObject({
      error: { code: 'resource_not_found', path: call.path },
    });
    expect(run.output.join('')).toContain('tasdiq eval run --all');
    expect(await readdir(subfolder)).toEqual([]);
  });

  it.each(['01ARZ3NDEKTSV4RRFFQ69G5FAA', '01ARZ3'])(
    'reports the missing run %s the same way in every command',
    async (runId) => {
      const root = await createFixtureProject();

      const calls = [
        { argv: ['show', 'run', runId], path: '<id>' },
        { argv: ['show', 'case', 'greets', '--run', runId], path: '--run' },
        { argv: ['report', runId], path: '<run-id>' },
        { argv: ['diff', 'latest', runId], path: '<candidate-run-id>' },
        { argv: ['eval', 'cancel', runId], path: '<run-id>' },
        { argv: ['eval', 'run', 'refund', '--baseline', runId], path: '--baseline' },
      ];

      await mkdir(join(root, '.tasdiq'));

      valueFromExit(
        await Effect.runPromiseExit(
          withStoreScope((owner) =>
            Effect.gen(function* () {
              const { runs } = yield* openStore(join(root, '.tasdiq', 'runs.db'), owner);

              const run = yield* runs.createRun({
                schemaId: 'tasdiq.project',
                configHash: 'only',
                configJson: '{}',
              });

              yield* runs.finalizeRun(run.id, 'completed');
            }),
          ),
        ),
      );

      for (const { argv, path } of calls) {
        const run = await runJson(root, argv);
        expect(run.exitCode).toBe(2);
        expect(run.document).toMatchObject({
          error: {
            code: 'resource_not_found',
            message: `Run ${runId} was not found.`,
            path,
          },
        });
        expect(run.document).toHaveProperty(
          'error.hint',
          expect.stringContaining('`tasdiq list runs`'),
        );
      }
    },
  );

  it('retrieves the schema id advertised by JSON help from the generated registry', async () => {
    const listed = await runJson(process.cwd(), ['schema', 'list']);
    expect(listed.exitCode).toBe(0);
    expect(listed.document).toMatchObject({
      ok: true,
      command: 'schema.list',
    });
    expect(listed.document).toHaveProperty(
      'result.items',
      expect.arrayContaining([{ file: 'command-request.json', id: 'tasdiq.command-request' }]),
    );

    const printed = await runJson(process.cwd(), ['schema', 'print', 'tasdiq.command-request']);
    expect(printed.exitCode).toBe(0);
    expect(printed.document).toMatchObject({
      ok: true,
      command: 'schema.print',
      result: {
        file: 'command-request.json',
        id: 'tasdiq.command-request',
        schema: { $schema: 'https://json-schema.org/draft/2020-12/schema' },
      },
    });

    for (const name of ['tasdiq.agent', 'agent.json', 'agent']) {
      const agent = await runJson(process.cwd(), ['schema', 'print', name]);
      expect(agent.document).toMatchObject({ result: { file: 'agent.json', id: 'tasdiq.agent' } });
    }

    const shared = await runJson(process.cwd(), ['schema', 'print', 'tasdiq.agent-invocation']);
    expect(shared.document).toMatchObject({
      error: {
        code: 'cli_usage',
        details: { schema_ids: ['tasdiq.agent-request', 'tasdiq.agent-response'] },
      },
    });

    const missing = await runJson(process.cwd(), ['schema', 'print', 'missing']);
    expect(missing.exitCode).toBe(2);
    expect(missing.document).toMatchObject({
      command: 'schema.print',
      error: { code: 'resource_not_found' },
    });
  });
});
