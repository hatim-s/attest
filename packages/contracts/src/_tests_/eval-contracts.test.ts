import { parseWithSchemaSync, parseWithSchema } from '../schema/parse.js';
import * as Schema from 'effect/Schema';
import type { JsonValue } from '../project/shared.js';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cliEventSchema, cliResultSchema } from '../cli/protocol.js';
import { commandRequestSchema } from '../cli/command-request.js';
import { evalCancelRequestSchema, evalCancelResultSchema } from '../eval/cancel.js';
import { evalFinalResultDataSchema } from '../eval/event.js';
import { evalEventStreamSchema } from '../eval/event-stream.js';
import { evalRunRequestSchema, evalRunSchema, type EvalRunRequest } from '../eval/run.js';
import { compileGeneratedSchema } from './support/compile-generated-schema.js';

const fixturesDirectory = resolve(import.meta.dirname, 'fixtures');

/** Reads one committed JSON golden without weakening its unknown boundary. */
const readJsonFixture = async (relativePath: string): Promise<JsonValue> =>
  parseWithSchemaSync(
    Schema.Json,
    JSON.parse(await readFile(resolve(fixturesDirectory, relativePath), 'utf8')),
  );

/** Reads a JSONL golden while preserving the line order asserted by the event-stream contract. */
const readJsonlFixture = async (relativePath: string): Promise<JsonValue[]> =>
  (await readFile(resolve(fixturesDirectory, relativePath), 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => parseWithSchemaSync(Schema.Json, JSON.parse(line)));

const structuredTestRequest = {
  schema: 'tasdiq.command-request',
  command: 'eval.run',
  test_ids: ['refund'],
  case_ids: ['refund-basic'],
  tags: ['smoke'],
  concurrency: 2,
  timeout_ms: 60_000,
  baseline_run_id: '01ARZ3NDEKTSV4RRFFQ69G5FAA',
  junit_path: 'artifacts/refund.xml',
} as const satisfies EvalRunRequest;

const failedResult = {
  schema: 'tasdiq.cli-result',
  ok: false,
  command: 'eval.run',
  error: {
    code: 'run_failed',
    message: 'Evaluation could not complete.',
    retryable: true,
  },
} as const;

describe('eval run request contract', () => {
  it('accepts exact test/case/tag selection and every execution field', () => {
    expect(parseWithSchema(evalRunRequestSchema, structuredTestRequest).ok).toBe(true);
    expect(parseWithSchema(commandRequestSchema, structuredTestRequest).ok).toBe(true);
  });

  it('accepts all-selection with watch, and leaves the output format to the call', () => {
    expect(
      parseWithSchema(evalRunRequestSchema, {
        schema: 'tasdiq.command-request',
        command: 'eval.run',
        all: true,
        watch: true,
      }).ok,
    ).toBe(true);
    expect(
      parseWithSchema(evalRunRequestSchema, {
        schema: 'tasdiq.command-request',
        command: 'eval.run',
        all: true,
        output: 'json',
      }).ok,
    ).toBe(false);
  });

  it('rejects missing or ambiguous selection and unknown fields', () => {
    expect(
      parseWithSchema(evalRunRequestSchema, {
        schema: 'tasdiq.command-request',
        command: 'eval.run',
      }).ok,
    ).toBe(false);
    expect(
      parseWithSchema(evalRunRequestSchema, {
        ...structuredTestRequest,
        all: true,
      }).ok,
    ).toBe(false);
    expect(
      parseWithSchema(evalRunRequestSchema, {
        ...structuredTestRequest,
        config_path: 'tasdiq.config.ts',
        suites: ['unknown-suite'],
      }).ok,
    ).toBe(false);
    expect(
      parseWithSchema(commandRequestSchema, { ...structuredTestRequest, command: 'run' }).ok,
    ).toBe(false);
    expect(
      parseWithSchema(commandRequestSchema, { ...structuredTestRequest, command: 'eval.add' }).ok,
    ).toBe(false);
  });

  it('keeps the committed request golden aligned with runtime and generated schemas', async () => {
    const request = await readJsonFixture('eval-run/request.json');

    expect(parseWithSchema(evalRunRequestSchema, request).ok).toBe(true);
    expect(compileGeneratedSchema('eval-run-request.json')(request)).toBe(true);
    expect(compileGeneratedSchema('command-request.json')(request)).toBe(true);
  });
});

describe('immutable eval run metadata contract', () => {
  it('freezes resource hashes, selection order, snapshot hash, and effective command', async () => {
    const fixture = await readJsonFixture('eval-run/eval-run.json');
    const parsed = parseWithSchemaSync(evalRunSchema, fixture);

    expect(parsed.snapshot.selected_cases.map(({ configured_index }) => configured_index)).toEqual([
      0, 1,
    ]);
    expect(parsed.effective_command.command_path).toEqual(['eval', 'run']);
    expect(parsed.effective_command.resolved).toMatchObject({
      concurrency: 2,
      timeout_ms: 60_000,
      output: 'jsonl',
      watch: false,
      execution: {
        workers: {
          count: 4,
          directory: '.tasdiq/runs/{run_id}/workers/{worker_index}',
        },
      },
    });
    expect(compileGeneratedSchema('eval-run.json')(fixture)).toBe(true);
  });

  it('rejects top-level run spelling and mutable or unknown snapshot metadata', async () => {
    const run = parseWithSchemaSync(evalRunSchema, await readJsonFixture('eval-run/eval-run.json'));

    expect(
      parseWithSchema(evalRunSchema, {
        ...run,
        effective_command: { ...run.effective_command, command_path: ['run'] },
      }).ok,
    ).toBe(false);
    expect(parseWithSchema(evalRunSchema, { ...run, status: 'running' }).ok).toBe(false);
    expect(
      parseWithSchema(evalRunSchema, {
        ...run,
        snapshot: { ...run.snapshot, config_path: 'tasdiq.config.ts' },
      }).ok,
    ).toBe(false);
  });
});

describe('eval event conformance and sequencing', () => {
  it('accepts actual completion order while retaining configured case indexes', async () => {
    const events = await readJsonlFixture('eval-run/events.jsonl');
    const stream = parseWithSchemaSync(evalEventStreamSchema, events);
    const completed = stream.filter((event) => event.event === 'case_completed');

    expect(completed.map(({ data }) => data.configured_index)).toEqual([1, 0]);
    expect(completed.map(({ data }) => data.completion_index)).toEqual([0, 1]);
    expect(stream.at(-1)?.event).toBe('result');
    expect(events.every((event) => parseWithSchema(cliEventSchema, event).ok)).toBe(true);
    const validateGeneratedEvent = compileGeneratedSchema('eval-event.json');
    events.forEach((event) => expect(validateGeneratedEvent(event)).toBe(true));
  });

  it('rejects nondeterministic sequence, duplicate configured indexes, and a non-final result', async () => {
    const events = parseWithSchemaSync(
      evalEventStreamSchema,
      await readJsonlFixture('eval-run/events.jsonl'),
    );

    const badSequence = events.map((event) => ({ ...event }));
    badSequence[3] = { ...badSequence[3]!, sequence: 9 };
    const duplicateStartIndex = events.map((event) => ({ ...event }));
    const secondStart = duplicateStartIndex[2];

    if (secondStart?.event !== 'case_started') throw new Error('Golden case-start event drifted.');
    duplicateStartIndex[2] = {
      ...secondStart,
      data: { ...secondStart.data, configured_index: 0 },
    };

    expect(parseWithSchema(evalEventStreamSchema, badSequence).ok).toBe(false);
    expect(parseWithSchema(evalEventStreamSchema, duplicateStartIndex).ok).toBe(false);
    expect(parseWithSchema(evalEventStreamSchema, events.slice(0, -1)).ok).toBe(false);
  });

  it('rejects a second run_started inside an otherwise valid stream', async () => {
    const events = parseWithSchemaSync(
      evalEventStreamSchema,
      await readJsonlFixture('eval-run/events.jsonl'),
    );

    const candidate = [events[0]!, events[0]!, ...events.slice(1)].map((event, sequence) => ({
      ...event,
      sequence,
    }));

    const result = parseWithSchema(evalEventStreamSchema, candidate);

    expect(result.ok).toBe(false);

    if (!result.ok)
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({
          path: [1, 'event'],
          message: 'run_started must occur only at stream position zero',
        }),
      );
  });

  it('rejects restarting a completed case identity at a fresh configured index', async () => {
    const events = parseWithSchemaSync(
      evalEventStreamSchema,
      await readJsonlFixture('eval-run/events.jsonl'),
    );

    const [
      started,
      firstStart,
      secondStart,
      firstCompletion,
      secondCompletion,
      completed,
      resultEvent,
    ] = events;

    if (
      firstStart?.event !== 'case_started' ||
      secondStart?.event !== 'case_started' ||
      firstCompletion?.event !== 'case_completed' ||
      secondCompletion?.event !== 'case_completed'
    )
      throw new Error('Golden case lifecycle drifted.');

    const candidate = [
      started!,
      secondStart,
      firstCompletion,
      {
        ...firstStart,
        data: {
          ...firstStart.data,
          test_id: secondStart.data.test_id,
          case_id: secondStart.data.case_id,
        },
      },
      {
        ...secondCompletion,
        data: {
          ...secondCompletion.data,
          test_id: secondStart.data.test_id,
          case_id: secondStart.data.case_id,
        },
      },
      completed!,
      resultEvent!,
    ].map((event, sequence) => ({ ...event, sequence }));

    const result = parseWithSchema(evalEventStreamSchema, candidate);

    expect(result.ok).toBe(false);

    if (!result.ok)
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({
          path: [3, 'data', 'configured_index'],
          message: 'case starts must have unique identities and configured indexes',
        }),
      );
  });

  it('freezes the complete 0/1/2/3/4/130 exit-code matrix and shared final result envelope', async () => {
    const events = parseWithSchemaSync(
      evalEventStreamSchema,
      await readJsonlFixture('eval-run/events.jsonl'),
    );

    const resultEvent = events.at(-1);

    if (resultEvent?.event !== 'result') throw new Error('Golden final result event drifted.');
    const failingSuccess = resultEvent.data.result;

    if (!failingSuccess.ok) throw new Error('Golden evaluated-failure result drifted.');

    const { run_id, snapshot_hash, status, summary } = failingSuccess.result;

    const passingSuccess = {
      ...failingSuccess,
      result: { run_id, snapshot_hash, status, summary, verdict: 'pass' },
    };

    expect(
      parseWithSchema(evalFinalResultDataSchema, { exit_code: 0, result: passingSuccess }).ok,
    ).toBe(true);
    expect(
      parseWithSchema(evalFinalResultDataSchema, { exit_code: 1, result: failingSuccess }).ok,
    ).toBe(true);

    // Exit 1 is for a run that was graded, so an error never takes it.
    expect(
      parseWithSchema(evalFinalResultDataSchema, { exit_code: 1, result: failedResult }).ok,
    ).toBe(false);

    for (const exit_code of [2, 3, 4, 130] as const) {
      const data = { exit_code, result: failedResult };
      expect(parseWithSchema(evalFinalResultDataSchema, data).ok).toBe(true);
      expect(
        parseWithSchema(evalEventStreamSchema, [
          {
            schema: 'tasdiq.cli-event',
            sequence: 0,
            time: '2026-08-08T10:00:00.000Z',
            event: 'result',
            data,
          },
        ]).ok,
      ).toBe(true);
    }

    expect(
      parseWithSchema(evalFinalResultDataSchema, { exit_code: 0, result: failedResult }).ok,
    ).toBe(false);
    expect(parseWithSchema(cliResultSchema, failingSuccess).ok).toBe(true);
  });
});

describe('eval cancellation contract', () => {
  it('accepts strict request/result goldens through specialized and shared contracts', async () => {
    const request = await readJsonFixture('eval-cancel/request.json');
    const result = await readJsonFixture('eval-cancel/result.json');

    expect(parseWithSchema(evalCancelRequestSchema, request).ok).toBe(true);
    expect(parseWithSchema(commandRequestSchema, request).ok).toBe(true);
    expect(parseWithSchema(evalCancelResultSchema, result).ok).toBe(true);
    expect(parseWithSchema(cliResultSchema, result).ok).toBe(true);
    expect(compileGeneratedSchema('eval-cancel-request.json')(request)).toBe(true);
    expect(compileGeneratedSchema('eval-cancel-result.json')(result)).toBe(true);
  });
});
