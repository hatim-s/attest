import * as Effect from 'effect/Effect';
import { execFile } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  parseWithSchemaSync,
  CLI_EVENT_SCHEMA_ID,
  CLI_RESULT_SCHEMA_ID,
  COMMAND_REQUEST_SCHEMA_ID,
  isJsonValue,
  isJsonObject,
  isString,
  isNumber,
  isBoolean,
  cliHelpSchema,
  cliResultSchema,
  evalCancelResultSchema,
  evalEventSchema,
  evalEventStreamSchema,
  type EvalEvent,
  type EvalRunRequest,
} from '@attest/contracts';
import { LocalError } from '@attest/local';
import { cancelConfiguration, runConfiguration } from '@attest/local/eval';
import type {
  authenticatedCloudClient as cloudClient,
  resolveCloudUploadProject as uploadProject,
  uploadCloudRun as uploadRun,
} from '@attest/local/cloud';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFixtureProject,
  nonInteractive,
  runCommand as executeCommand,
  temporaryDirectory,
  type CliRun,
} from '../../../_tests_/support/cli-test-support.js';
import { getCliErrorDefinition } from '../../../errors/error-catalog.js';
import { runCli as executeCli } from '../../../run-cli.js';
import type { CliInteraction } from '../../shared/cli-interaction.js';

const RUN_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

const BASELINE_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAA';

const SNAPSHOT_HASH = 'f'.repeat(64);

const PROJECT_HASH = 'a'.repeat(64);

const TIME = '2026-08-08T10:00:00.000Z';

const PTY_DRIVER = fileURLToPath(new URL('../../../_tests_/support/drive-pty.py', import.meta.url));

const PTY_CHILD = fileURLToPath(new URL('./fixtures/eval-command-pty.ts', import.meta.url));

const execFileAsync = promisify(execFile);

const run = vi.fn<typeof runConfiguration>();

const cancel = vi.fn<typeof cancelConfiguration>();

const services = { eval: { runConfiguration: run, cancelConfiguration: cancel } };

const runCommand = (...[root, argv, options]: Parameters<typeof executeCommand>) =>
  executeCommand(root, argv, { ...options, services });

const runCli = (...[argv, options]: Parameters<typeof executeCli>) =>
  executeCli(argv, { ...options, services });

const cancellationSuccess = () =>
  parseWithSchemaSync(evalCancelResultSchema, {
    schema: CLI_RESULT_SCHEMA_ID,
    ok: true,
    command: 'eval.cancel',
    project_hash_before: PROJECT_HASH,
    project_hash_after: PROJECT_HASH,
    result: { run_id: RUN_ID, status: 'cancellation_requested' },
    warnings: [],
  });

/** Builds a fully valid stream with completion order intentionally different from configured order. */
const completedEvents = (verdict: 'fail' | 'pass' = 'pass'): readonly EvalEvent[] => {
  const summary = {
    total_cases: 2,
    passed_cases: verdict === 'pass' ? 2 : 1,
    failed_cases: verdict === 'pass' ? 0 : 1,
    error_cases: 0,
    metric_error_count: 0,
  };

  const exitCode = verdict === 'pass' ? 0 : 1;
  const reason = 'exact failed: output does not equal expected';

  const failing = {
    failing_cases: [{ test_id: 'refund', case_id: 'basic', verdict: 'fail', reason }],
    omitted_failing_cases: 0,
  };

  return parseWithSchemaSync(evalEventStreamSchema, [
    {
      schema: CLI_EVENT_SCHEMA_ID,
      sequence: 0,
      time: TIME,
      event: 'run_started',
      data: {
        run_id: RUN_ID,
        snapshot_hash: SNAPSHOT_HASH,
        total_cases: 2,
        concurrency: 2,
        timeout_ms: 60000,
      },
    },
    {
      schema: CLI_EVENT_SCHEMA_ID,
      sequence: 1,
      time: TIME,
      event: 'case_started',
      data: { run_id: RUN_ID, test_id: 'refund', case_id: 'basic', configured_index: 0 },
    },
    {
      schema: CLI_EVENT_SCHEMA_ID,
      sequence: 2,
      time: TIME,
      event: 'case_started',
      data: { run_id: RUN_ID, test_id: 'refund', case_id: 'delayed', configured_index: 1 },
    },
    {
      schema: CLI_EVENT_SCHEMA_ID,
      sequence: 3,
      time: TIME,
      event: 'case_completed',
      data: {
        run_id: RUN_ID,
        test_id: 'refund',
        case_id: 'delayed',
        configured_index: 1,
        completion_index: 0,
        outcome: 'completed',
        verdict: 'pass',
      },
    },
    {
      schema: CLI_EVENT_SCHEMA_ID,
      sequence: 4,
      time: TIME,
      event: 'case_completed',
      data: {
        run_id: RUN_ID,
        test_id: 'refund',
        case_id: 'basic',
        configured_index: 0,
        completion_index: 1,
        outcome: 'completed',
        verdict,
      },
    },
    {
      schema: CLI_EVENT_SCHEMA_ID,
      sequence: 5,
      time: TIME,
      event: 'run_completed',
      data: { run_id: RUN_ID, status: 'completed', summary },
    },
    {
      schema: CLI_EVENT_SCHEMA_ID,
      sequence: 6,
      time: TIME,
      event: 'result',
      data: {
        exit_code: exitCode,
        result: {
          schema: CLI_RESULT_SCHEMA_ID,
          ok: true,
          command: 'eval.run',
          project_hash_before: PROJECT_HASH,
          project_hash_after: PROJECT_HASH,
          result: {
            run_id: RUN_ID,
            snapshot_hash: SNAPSHOT_HASH,
            status: 'completed',
            summary,
            verdict,
            ...(verdict === 'pass' ? undefined : failing),
          },
          warnings: [],
        },
      },
    },
  ]);
};

/** Builds one catalog-shaped terminal infrastructure failure for renderer parity checks. */
const failedEvents = (): readonly EvalEvent[] =>
  parseWithSchemaSync(evalEventStreamSchema, [
    {
      schema: CLI_EVENT_SCHEMA_ID,
      sequence: 0,
      time: TIME,
      event: 'run_started',
      data: {
        run_id: RUN_ID,
        snapshot_hash: SNAPSHOT_HASH,
        total_cases: 0,
        concurrency: 1,
        timeout_ms: 60000,
      },
    },
    {
      schema: CLI_EVENT_SCHEMA_ID,
      sequence: 1,
      time: TIME,
      event: 'run_completed',
      data: {
        run_id: RUN_ID,
        status: 'failed',
        summary: {
          total_cases: 0,
          passed_cases: 0,
          failed_cases: 0,
          error_cases: 0,
          metric_error_count: 0,
        },
      },
    },
    {
      schema: CLI_EVENT_SCHEMA_ID,
      sequence: 2,
      time: TIME,
      event: 'result',
      data: {
        exit_code: 4,
        result: {
          schema: CLI_RESULT_SCHEMA_ID,
          ok: false,
          command: 'eval.run',
          error: {
            code: 'run_failed',
            message: 'Eval run encountered an infrastructure error.',
            retryable: true,
          },
        },
      },
    },
  ]);

/** Replays fixed events as the async stream the local runner returns. */
const eventSource = async function* (events: readonly EvalEvent[]): AsyncGenerator<EvalEvent> {
  await Promise.resolve();
  yield* events;
};

/** Runs the real CLI in `root` with the local eval runner replaced by the per-test mocks. */
const parse = (
  argv: readonly string[],
  interaction: Partial<CliInteraction> = {},
  root = process.cwd(),
): Promise<CliRun> => runCommand(root, argv, { interaction });

beforeEach(() => {
  run.mockImplementation(() => Effect.succeed(eventSource(completedEvents())));
  cancel.mockReturnValue(
    Effect.succeed({
      projectHash: PROJECT_HASH,
      runId: RUN_ID,
      status: 'cancellation_requested',
    }),
  );
});

afterEach(() => {
  vi.resetAllMocks();
});

describe('eval request normalization', () => {
  it('normalizes every run flag through the frozen request schema', async () => {
    run.mockReturnValue(Effect.succeed(eventSource(completedEvents('fail'))));

    const harness = await parse([
      'eval',
      'run',
      'refund',
      'returns',
      '--case',
      'basic',
      '--case',
      'delayed',
      '--tag',
      'smoke',
      '--tag',
      'api',
      '--folder',
      'billing/refunds',
      '--dataset',
      'shared',
      '--sample',
      '25',
      '--seed',
      'review',
      '--concurrency',
      '2',
      '--timeout',
      '60s',
      '--baseline',
      BASELINE_ID,
      '--junit',
      'artifacts/eval.xml',
      '--output',
      'json',
    ]);

    expect(run.mock.calls[0]?.[0]).toEqual({
      schema: COMMAND_REQUEST_SCHEMA_ID,
      command: 'eval.run',
      test_ids: ['refund', 'returns'],
      case_ids: ['basic', 'delayed'],
      tags: ['smoke', 'api'],
      folders: ['billing/refunds'],
      dataset_ids: ['shared'],
      sample: { count: 25, seed: 'review' },
      concurrency: 2,
      timeout_ms: 60000,
      baseline_run_id: BASELINE_ID,
      junit_path: 'artifacts/eval.xml',
      output: 'json',
    });
    expect(run.mock.calls[0]?.[1].signal).toBeInstanceOf(AbortSignal);
    expect(harness.exitCode).toBe(1);
    expect(harness.output).toHaveLength(1);
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(harness.output[0]!))).toMatchObject({
      ok: true,
      command: 'eval.run',
      result: { verdict: 'fail' },
    });
  });
  it('normalizes a complete stdin JSON request without mixing flag values', async () => {
    const request: EvalRunRequest = {
      schema: COMMAND_REQUEST_SCHEMA_ID,
      command: 'eval.run',
      all: true,
      concurrency: 3,
      output: 'jsonl',
    };

    const harness = await parse(['eval', 'run', '--from-json', '-'], {
      readStdin: () => Promise.resolve(JSON.stringify(request)),
    });

    expect(run.mock.calls[0]?.[0]).toEqual(request);

    const stream = parseWithSchemaSync(
      evalEventStreamSchema,
      harness.output.map((line) => parseWithSchemaSync(evalEventSchema, JSON.parse(line))),
    );

    expect(stream).toHaveLength(7);
    expect(stream.at(-1)).toMatchObject({ event: 'result' });
  });
  it('uses the TTY wizard only to supply a missing selection before schema validation', async () => {
    const prompt = vi.fn<CliInteraction['prompt']>(() => Promise.resolve('refund returns'));
    await parse(['eval', 'run'], { inputIsTTY: true, outputIsTTY: true, prompt });
    expect(prompt.mock.calls[0]?.[0]).toBe('Test ids (space-separated) or all [all]: ');
    expect(prompt.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      command: 'eval.run',
      output: 'human',
      test_ids: ['refund', 'returns'],
    });
  });
  it('selects every test when the wizard answer is empty', async () => {
    const prompt = vi.fn<CliInteraction['prompt']>(() => Promise.resolve(''));
    await parse(['eval', 'run'], { inputIsTTY: true, outputIsTTY: true, prompt });
    expect(run.mock.calls[0]?.[0]).toEqual({
      schema: COMMAND_REQUEST_SCHEMA_ID,
      command: 'eval.run',
      all: true,
      output: 'human',
    });
  });
});

describe('eval errors and no-write preflight', () => {
  it.each([
    {
      argv: ['eval', 'run', '--output', 'json'],
      code: 'cli_missing_input',
      message: 'Eval run selection is missing.',
    },
    {
      argv: ['eval', 'run', 'refund', '--all', '--output', 'json'],
      code: 'cli_usage',
      message: '`--all` conflicts with explicit test ids.',
    },
    {
      argv: ['eval', 'run', 'refund', '--watch', '--output', 'json'],
      code: 'cli_usage',
      message: '`--watch` requires human output.',
    },
    {
      argv: ['eval', 'run', 'refund', '--concurrency', '100000', '--output', 'json'],
      code: 'cli_usage',
      message: 'The eval run request does not match its schema.',
    },
  ])('emits stable $code for $message', async ({ argv, code, message }) => {
    const harness = await parse(argv);
    expect(run).not.toHaveBeenCalled();
    expect(harness.exitCode).toBe(2);
    expect(harness.errors).toEqual([]);
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(harness.output[0]!))).toMatchObject({
      ok: false,
      command: 'eval.run',
      error: { code, message },
    });
  });
  it('reports deterministic JSON-source conflicts before dispatch', async () => {
    const harness = await parse([
      'eval',
      'run',
      'refund',
      '--from-json',
      'request.json',
      '--all',
      '--output',
      'json',
    ]);

    const failure = parseWithSchemaSync(cliResultSchema, JSON.parse(harness.output[0]!));
    expect(failure).toMatchObject({
      ok: false,
      error: {
        code: 'cli_usage',
        details: { conflicting_fields: ['--all', '--output', '<test-id>'] },
      },
    });
    expect(run).not.toHaveBeenCalled();
  });
  it('does not create files or dispatch when validation fails', async () => {
    const root = await temporaryDirectory('attest-eval-no-write-');
    const harness = await parse(['eval', 'run', '--non-interactive'], {}, root);
    expect(harness.exitCode).toBe(2);
    expect(run).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });
  it('uses a structured mode observed inside an invalid JSON request', async () => {
    const harness = await parse(['eval', 'run', '--from-json', '-'], {
      readStdin: () =>
        Promise.resolve(
          JSON.stringify({
            schema: COMMAND_REQUEST_SCHEMA_ID,
            command: 'eval.run',
            all: true,
            output: 'jsonl',
            watch: true,
          }),
        ),
    });

    expect(harness.output).toHaveLength(1);
    expect(
      parseWithSchemaSync(evalEventStreamSchema, [JSON.parse(harness.output[0]!)])[0],
    ).toMatchObject({
      sequence: 0,
      event: 'result',
      data: { exit_code: 2, result: { ok: false, command: 'eval.run' } },
    });
  });
});

describe('eval output and sequencing', () => {
  it('preserves catalog identity and retryability across human, JSON, and JSONL terminals', async () => {
    const definition = getCliErrorDefinition('run_failed');
    expect(definition).toMatchObject({ exit_code: 4, retryable: true });

    for (const output of ['human', 'json', 'jsonl'] as const) {
      run.mockReturnValue(Effect.succeed(eventSource(failedEvents())));
      const harness = await parse(['eval', 'run', 'refund', '--output', output]);
      expect(harness.exitCode).toBe(definition.exit_code);
      const serialized = [...harness.errors, ...harness.output].join('\n');
      expect(serialized).toContain('run_failed');

      if (output !== 'human') expect(serialized).toContain('"retryable":true');
    }
  });
  it('renders watch progress live only for human output and retains one final result line', async () => {
    const harness = await parse(['eval', 'run', 'refund', '--watch']);
    expect(harness.errors).toEqual([]);
    expect(harness.output.slice(0, 3)).toEqual([
      `Run ${RUN_ID} started: 2 cases, concurrency 2.`,
      '[1] refund/basic started.',
      '[2] refund/delayed started.',
    ]);
    expect(harness.output.at(-1)).toContain(
      `Next:\n  attest show run ${RUN_ID}\n  attest report ${RUN_ID}\n  attest web --no-open\nCompare with a baseline run:\n  attest diff <base-run-id> ${RUN_ID}`,
    );
    expect(harness.output.at(-1)).not.toContain('\n  attest diff\n');
    expect(harness.output.at(-1)?.split('\n').at(-1)).toBe('Result: PASS (exit 0)');
  });
  it('streams validated JSONL live and preserves completion order', async () => {
    let release: (() => void) | undefined;

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const events = async function* (): AsyncGenerator<EvalEvent> {
      const completed = completedEvents();
      yield completed[0]!;
      await gate;
      yield* completed.slice(1);
    };

    run.mockReturnValue(Effect.succeed(events()));
    const output: string[] = [];

    const parsing = runCli(['eval', 'run', 'refund', '--output', 'jsonl'], {
      interaction: nonInteractive(),
      io: { error: () => undefined, output: (message) => output.push(message) },
    });

    await vi.waitFor(() => expect(output).toHaveLength(1));
    release?.();
    await parsing;

    const stream = parseWithSchemaSync(
      evalEventStreamSchema,
      output.map((line) => parseWithSchemaSync(evalEventSchema, JSON.parse(line))),
    );

    expect(stream.map(({ sequence }) => sequence)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(
      stream.filter(({ event }) => event === 'case_completed').map((event) => event.data),
    ).toMatchObject([
      { configured_index: 1, completion_index: 0 },
      { configured_index: 0, completion_index: 1 },
    ]);
    expect(stream.at(-1)).toMatchObject({ event: 'result', data: { exit_code: 0 } });
  });
  it('finishes a live JSONL prefix contiguously when its event source throws', async () => {
    const events = async function* (): AsyncGenerator<EvalEvent> {
      yield completedEvents()[0]!;
      await Promise.resolve();
      throw new Error('producer failed');
    };

    run.mockReturnValue(Effect.succeed(events()));

    const harness = await parse(['eval', 'run', 'refund', '--output', 'jsonl']);

    const stream = parseWithSchemaSync(
      evalEventStreamSchema,
      harness.output.map((line) => parseWithSchemaSync(evalEventSchema, JSON.parse(line))),
    );

    expect(stream.map(({ sequence }) => sequence)).toEqual([0, 1, 2]);
    expect(stream.map(({ event }) => event)).toEqual(['run_started', 'run_completed', 'result']);
    expect(stream.at(-2)).toMatchObject({
      event: 'run_completed',
      data: { status: 'failed', summary: { total_cases: 0, error_cases: 0 } },
    });
    expect(stream.at(-1)).toMatchObject({ event: 'result', data: { exit_code: 4 } });
    expect(harness.exitCode).toBe(4);
  });
  it('reports a JSONL source failure after the producer yields a successful result', async () => {
    const events = async function* (): AsyncGenerator<EvalEvent> {
      yield* completedEvents();
      await Promise.resolve();
      throw new Error('producer failed while finishing');
    };

    run.mockReturnValue(Effect.succeed(events()));
    const harness = await parse(['eval', 'run', 'refund', '--output', 'jsonl']);

    const stream = parseWithSchemaSync(
      evalEventStreamSchema,
      harness.output.map((line) => parseWithSchemaSync(evalEventSchema, JSON.parse(line))),
    );

    expect(stream.at(-2)).toMatchObject({ event: 'run_completed', data: { status: 'failed' } });
    expect(stream.at(-1)).toMatchObject({
      event: 'result',
      data: { exit_code: 4, result: { ok: false, error: { code: 'run_failed' } } },
    });
    expect(harness.exitCode).toBe(4);
  });
  it.each([1, 3, 6])('repairs a JSONL source that ends after %i events', async (length) => {
    run.mockReturnValue(Effect.succeed(eventSource(completedEvents().slice(0, length))));
    const harness = await parse(['eval', 'run', 'refund', '--output', 'jsonl']);

    const stream = parseWithSchemaSync(
      evalEventStreamSchema,
      harness.output.map((line) => parseWithSchemaSync(evalEventSchema, JSON.parse(line))),
    );

    expect(stream.at(-1)).toMatchObject({ event: 'result', data: { exit_code: 4 } });
    expect(stream.filter(({ event }) => event === 'result')).toHaveLength(1);
    expect(harness.exitCode).toBe(4);
  });
  it('validates terminal metadata before publishing a JSONL success', async () => {
    let events = completedEvents();
    const final = events.at(-1)!;

    if (final.event !== 'result' || !final.data.result.ok) throw new Error('Expected success.');
    const success = final.data.result;
    events = events.map((event) =>
      event === final
        ? parseWithSchemaSync(evalEventSchema, {
            ...final,
            data: {
              ...final.data,
              result: { ...success, result: { ...success.result, snapshot_hash: 'b'.repeat(64) } },
            },
          })
        : event,
    );
    run.mockReturnValue(Effect.succeed(eventSource(events)));
    const harness = await parse(['eval', 'run', 'refund', '--output', 'jsonl']);

    const stream = parseWithSchemaSync(
      evalEventStreamSchema,
      harness.output.map((line) => parseWithSchemaSync(evalEventSchema, JSON.parse(line))),
    );

    expect(stream.filter(({ event }) => event === 'result')).toHaveLength(1);
    expect(stream.at(-1)).toMatchObject({ event: 'result', data: { exit_code: 4 } });
    expect(harness.exitCode).toBe(4);
  });
  it('turns a sequence violation into one stable machine failure', async () => {
    const invalid = [...completedEvents()];
    invalid[1] = { ...invalid[1]!, sequence: 7 };
    run.mockReturnValue(Effect.succeed(eventSource(invalid)));
    const harness = await parse(['eval', 'run', 'refund', '--output', 'json']);
    expect(harness.exitCode).toBe(4);
    expect(harness.output).toHaveLength(1);
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(harness.output[0]!))).toMatchObject({
      ok: false,
      command: 'eval.run',
      error: { code: 'run_failed', path: '/events/1/sequence' },
    });
  });
});

describe('eval cancellation command', () => {
  it('normalizes the run id and emits the frozen JSON cancellation result', async () => {
    const harness = await parse([
      'eval',
      'cancel',
      RUN_ID,
      '--project',
      '/tmp/demo',
      '--output',
      'json',
    ]);

    expect(cancel).toHaveBeenCalledWith(
      {
        schema: COMMAND_REQUEST_SCHEMA_ID,
        command: 'eval.cancel',
        run_id: RUN_ID,
        output: 'json',
      },
      { project: '/tmp/demo', workingDirectory: process.cwd() },
    );
    expect(parseWithSchemaSync(evalCancelResultSchema, JSON.parse(harness.output[0]!))).toEqual(
      cancellationSuccess(),
    );
    expect(harness.exitCode).toBe(0);
  });
  it('accepts one complete cancellation request from JSON', async () => {
    const root = await temporaryDirectory('attest-eval-cancel-json-');
    await writeFile(
      join(root, 'cancel.json'),
      JSON.stringify({
        schema: COMMAND_REQUEST_SCHEMA_ID,
        command: 'eval.cancel',
        run_id: RUN_ID,
        output: 'human',
      }),
    );
    const harness = await parse(['eval', 'cancel', '--from-json', 'cancel.json'], {}, root);
    expect(cancel.mock.calls[0]?.[0]).toMatchObject({ command: 'eval.cancel', run_id: RUN_ID });
    expect(harness.output).toEqual([`Run ${RUN_ID}: cancellation requested.`]);
  });
  it('rejects missing and overlapping run ids before cancellation dispatch', async () => {
    const missing = await parse(['eval', 'cancel', '--output', 'json']);
    expect(missing.exitCode).toBe(2);
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(missing.output[0]!))).toMatchObject({
      error: { code: 'cli_missing_input' },
    });

    const overlapping = await parse([
      'eval',
      'cancel',
      RUN_ID,
      '--from-json',
      'cancel.json',
      '--output',
      'json',
    ]);

    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(overlapping.output[0]!))).toMatchObject({
      error: {
        code: 'cli_usage',
        details: { conflicting_fields: ['--output', '<run-id>'] },
      },
    });
    expect(cancel).not.toHaveBeenCalled();
  });
});

/** The PTY driver is a subprocess, so its evidence must validate before assertions read it. */
const parsePtyEvidence = (text: string) => {
  const value: unknown = JSON.parse(text);

  if (
    !isJsonValue(value) ||
    !isJsonObject(value) ||
    !isNumber(value.exit_code) ||
    !isString(value.output) ||
    !isBoolean(value.terminal_restored) ||
    !Array.isArray(value.steps_seen) ||
    !value.steps_seen.every(isBoolean)
  ) {
    throw new Error('Invalid PTY driver evidence.');
  }

  return {
    exit_code: value.exit_code,
    output: value.output,
    steps_seen: value.steps_seen,
    terminal_restored: value.terminal_restored,
  };
};

describe('eval command grammar and terminal behavior', () => {
  it('publishes structured help metadata without registering a top-level run alias', async () => {
    const root = await parse(['help', '--output', 'json']);
    const rootHelp = parseWithSchemaSync(cliResultSchema, JSON.parse(root.output[0]!));

    if (!rootHelp.ok) throw new Error('Expected root help.');
    const subcommands = parseWithSchemaSync(cliHelpSchema, rootHelp.result).command.subcommands;
    expect(subcommands.some(({ name }) => name === 'eval')).toBe(true);
    expect(subcommands.some(({ name }) => name === 'run')).toBe(false);
    const harness = await parse(['help', 'eval', 'run', '--output', 'json']);
    const document = parseWithSchemaSync(cliResultSchema, JSON.parse(harness.output[0]!));

    if (!document.ok) throw new Error('Expected eval run help.');
    const help = parseWithSchemaSync(cliHelpSchema, document.result);
    expect(help.command).toMatchObject({
      path: ['eval', 'run'],
      request_schema: COMMAND_REQUEST_SCHEMA_ID,
      arguments: [{ name: 'test-id', variadic: true, required: false }],
    });
    expect(help.command.options.find(({ name }) => name === 'case')).toMatchObject({
      repeatable: true,
      conflicts: ['from-json'],
    });
    expect(help.command.options.find(({ name }) => name === 'watch')?.conflicts).toEqual([
      'from-json',
      'output=json',
      'output=jsonl',
    ]);
    expect(help.command.constraints).toContain('--watch is available only with human output.');
  });
  it('returns 130 and restores terminal modes after SIGINT in the real wizard PTY', async () => {
    const root = await createFixtureProject();
    // The agent never answers, so the run is still in flight when the driver sends SIGINT.
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'agent.mjs'), 'setInterval(() => undefined, 1_000);\n');

    const steps = [
      { expect: 'Test ids (space-separated) or all [all]: ', send: 'refund\n' },
      { expect: ' started: ', send: '\u0003' },
    ];

    const { stderr, stdout } = await execFileAsync(
      'python3',
      [PTY_DRIVER, JSON.stringify(steps), 'bun', PTY_CHILD, root],
      { timeout: 20000 },
    );

    expect(stderr).toBe('');
    const evidence = parsePtyEvidence(stdout);
    expect(evidence).toMatchObject({
      exit_code: 130,
      steps_seen: [true, true],
      terminal_restored: true,
    });
    expect(evidence.output).toContain('Result: CANCELLED (exit 130)');
  });
});

it.each(['pass', 'fail'] as const)(
  'keeps the %s eval exit code and output when --upload is aborted',
  async (verdict) => {
    const uploadCloudRun = vi.fn<typeof uploadRun>(({ signal }) => {
      process.emit('SIGINT');

      if (signal?.aborted) {
        throw new LocalError('cancelled', 'Cloud request did not complete.');
      }

      return Effect.succeed({ url: 'https://cloud.test/run', unchanged: false });
    });

    const authenticatedCloudClient = vi
      .fn<typeof cloudClient>()
      .mockReturnValue(
        Effect.succeed({ baseUrl: 'https://cloud.test', request: vi.fn(), upload: vi.fn() }),
      );

    const resolveCloudUploadProject = vi.fn<typeof uploadProject>().mockReturnValue(
      Effect.succeed({
        root: process.cwd(),
        projectId: 'p',
        client: await Effect.runPromise(authenticatedCloudClient('unused')),
        signal: undefined,
      }),
    );

    run.mockReturnValue(Effect.succeed(eventSource(completedEvents(verdict))));

    const result = await executeCommand(
      process.cwd(),
      ['eval', 'run', '--all', '--upload', '--output', 'json'],
      {
        services: {
          ...services,
          cloud: { authenticatedCloudClient, resolveCloudUploadProject, uploadCloudRun },
        },
      },
    );

    expect(result.exitCode).toBe(verdict === 'pass' ? 0 : 1);
    expect(uploadCloudRun).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN_ID }));
    expect(result.output).toHaveLength(1);
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(result.output[0]!))).toMatchObject({
      ok: true,
      result: { run_id: RUN_ID, verdict },
    });
  },
);

it.each(['credentials', 'project'] as const)(
  'rejects invalid cloud %s before starting an eval with --upload',
  async (failure) => {
    const client = { baseUrl: 'https://cloud.test', request: vi.fn(), upload: vi.fn() };

    const authenticatedCloudClient = vi.fn(() => {
      if (failure === 'credentials')
        return Effect.fail(
          new LocalError('cloud_credentials_invalid', 'Invalid cloud credentials.'),
        );

      return Effect.succeed(client);
    });

    const resolveCloudUploadProject = vi.fn(() => {
      return Effect.fail(
        new LocalError('project_invalid', 'Project link belongs to a different cloud project.'),
      );
    });

    const result = await executeCommand(
      process.cwd(),
      ['eval', 'run', '--all', '--upload', '--output', 'json'],
      {
        services: { ...services, cloud: { authenticatedCloudClient, resolveCloudUploadProject } },
      },
    );

    expect(result.exitCode).toBe(failure === 'credentials' ? 2 : 1);
    expect(run).not.toHaveBeenCalled();
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(result.output[0]!))).toMatchObject({
      ok: false,
      error: { code: failure === 'credentials' ? 'cloud_credentials_invalid' : 'project_invalid' },
    });
  },
);

it('aborts and joins an admitted run after a stream failure while keeping signals installed', async () => {
  const { EvalApplication } = await import('@attest/local/application');
  const controller = new AbortController();
  const listeners = process.listenerCount('SIGINT');
  const lines: string[] = [];
  let forced = false;
  let joined = false;
  let listeningDuringJoin = false;

  const timer = setTimeout(() => {
    forced = true;
    controller.abort();
  }, 250);

  run.mockImplementation(() =>
    Effect.gen(function* () {
      const application = yield* EvalApplication;

      const fiber = yield* Effect.forkIn(
        Effect.uninterruptible(
          Effect.callback<void>((resume) => {
            const abort = () => resume(Effect.void);

            if (controller.signal.aborted) abort();
            else controller.signal.addEventListener('abort', abort, { once: true });

            return Effect.sync(() => controller.signal.removeEventListener('abort', abort));
          }).pipe(
            Effect.ensuring(
              Effect.promise(async () => {
                await new Promise<void>((resolve) => setTimeout(resolve, 5));
                listeningDuringJoin = process.listenerCount('SIGINT') > listeners;
                joined = true;
              }),
            ),
          ),
        ),
        application.scope,
      );

      application.runs.push({ fiber, controller });

      return {
        async *[Symbol.asyncIterator]() {
          yield await Promise.reject(new LocalError('run_failed', 'The eval stream failed.'));
        },
      };
    }),
  );

  try {
    const code = await runCli(['eval', 'run', 'refund', '--output', 'json'], {
      interaction: nonInteractive(),
      io: { error: () => {}, output: (line) => lines.push(line) },
    });

    expect(forced).toBe(false);
    expect(controller.signal.aborted).toBe(true);
    expect(joined).toBe(true);
    expect(listeningDuringJoin).toBe(true);
    expect(code).toBe(getCliErrorDefinition('run_failed').exit_code);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      error: { code: 'run_failed', message: 'The eval stream failed.' },
    });
    expect(process.listenerCount('SIGINT')).toBe(listeners);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
});

it('prints the terminal result before the upload URL', async () => {
  run.mockReturnValue(Effect.succeed(eventSource(completedEvents())));
  const lines: string[] = [];
  const client = { baseUrl: 'https://cloud.test', request: vi.fn(), upload: vi.fn() };

  const code = await executeCli(['eval', 'run', '--all', '--upload', '--output', 'json'], {
    workingDirectory: process.cwd(),
    interaction: nonInteractive(),
    io: { output: (line) => lines.push(line), error: (line) => lines.push(line) },
    services: {
      ...services,
      cloud: {
        authenticatedCloudClient: () => Effect.succeed(client),
        resolveCloudUploadProject: () =>
          Effect.succeed({ root: process.cwd(), projectId: 'p', client, signal: undefined }),
        uploadCloudRun: () => Effect.succeed({ url: 'https://cloud.test/run', unchanged: false }),
      },
    },
  });

  expect(code).toBe(0);
  expect(lines).toHaveLength(2);
  expect(JSON.parse(lines[0]!)).toMatchObject({ ok: true });
  expect(lines[1]).toBe('https://cloud.test/run');
});
