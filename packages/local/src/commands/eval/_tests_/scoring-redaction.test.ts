import { createHash } from 'node:crypto';
import * as Scope from 'effect/Scope';
import * as Exit from 'effect/Exit';
import { onTestFinished as finishNative } from 'vitest';
import { valueFromExit } from '../../../internal/effect-exit.js';
import * as Effect from 'effect/Effect';
import { stripStruct } from '@tasdiq/contracts';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parseWithSchemaSync,
  AGENT_PROTOCOL,
  AGENT_RESOURCE_SCHEMA_ID,
  METRIC_RESOURCE_SCHEMA_ID,
  TEST_RESOURCE_SCHEMA_ID,
  evalRunSchema,
  type EvalRun,
  type MetricResource,
} from '@tasdiq/contracts';
import { type CacheStore } from '@tasdiq/core';
import { writeModelTurn, type CaseExecution, type ResolvedEvalCase } from '@tasdiq/runtime';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Schema from 'effect/Schema';

import { REDACTED, redactSecretJson } from '@tasdiq/executor/invoke';
import { openTestStore as openStore, run as executeB2 } from '../../../store/_tests_/b1-fixture.js';
import { createEvalCaseRunner } from '../eval-agent-runner.js';
import { createEvalMetricEvaluator } from '../eval-metric-runner.js';
import { createEvalArtifactWriter, createEvalPersistenceAdapter } from '../eval-persistence.js';
import type { ResolvedEvalCaseInput } from '../eval-resolver.js';

const directories: string[] = [];

const emptyCache: CacheStore = {
  get: () => Effect.succeed(undefined),
  put: () => Effect.void,
};

/** Writes `{ token }` as the agent output once stdin closes. */
const tokenAgent = (token: string): string =>
  [
    "process.stdin.resume().on('end', () => {",
    `  process.stdout.write(JSON.stringify({ protocol: 'tasdiq.agent-invocation', output: { token: ${JSON.stringify(token)} } }));`,
    '});',
  ].join('\n');

/** Echoes the whole metric request to stderr and fails, so stderr evidence quotes the output. */
const ECHO_METRIC = [
  "let source = '';",
  "process.stdin.on('data', (chunk) => { source += chunk; }).on('end', () => {",
  '  process.stderr.write(source);',
  '  process.exitCode = 7;',
  '});',
].join('\n');

const metric = (id: string, definition: MetricResource['definition']) => ({
  metric: { schema: METRIC_RESOURCE_SCHEMA_ID, id, name: id, definition },
});

const JUDGE_METRIC = metric('judge', {
  kind: 'judge',
  model: 'openai/gpt-5',
  rubric: 'Score the answer.',
  threshold: 0.5,
});

/** Answers a judge call with a verdict whose rationale quotes the whole request. */
const quoteRequest = (body: string): string =>
  JSON.stringify({ score: 1, rationale: `Judged request: ${body}` });

/**
 * Streams OpenAI Responses API events on loopback so model calls run without the network. The
 * default answer quotes the request, so provider response text carries the prompt.
 */
const startJudgeProvider = async (
  answer: (body: string) => string = quoteRequest,
): Promise<{ requests: string[] }> => {
  const requests: string[] = [];

  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    request.on('end', () => {
      requests.push(body);
      const text = answer(body);

      const events = [
        { type: 'response.output_text.delta', delta: text, sequence_number: 1 },
        {
          type: 'response.completed',
          sequence_number: 2,
          response: {
            model: 'gpt-5',
            status: 'completed',
            output: [],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ];

      // The delay keeps the first call in flight while a concurrent identical call arrives.
      setTimeout(() => {
        response.setHeader('content-type', 'text/event-stream');
        response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
      }, 100);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = parseWithSchemaSync(stripStruct({ port: Schema.Finite }), server.address());
  vi.stubEnv('OPENAI_API_KEY', 'judge-test-key');
  vi.stubEnv('OPENAI_BASE_URL', `http://127.0.0.1:${port}/v1`);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    server.close();
  });

  return { requests };
};

/** Rejects Anthropic calls with an error that repeats both credentials, as some gateways do. */
const startRejectingProvider = async (key: string, token: string): Promise<void> => {
  const server = createServer((request, response) => {
    request.resume().on('end', () => {
      response.statusCode = 401;
      response.setHeader('content-type', 'application/json');
      const { authorization, 'x-api-key': apiKey } = request.headers;
      const message = `Incorrect API key provided: ${String(apiKey)}, ${authorization}`;
      response.end(
        JSON.stringify({ type: 'error', error: { type: 'authentication_error', message } }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = parseWithSchemaSync(stripStruct({ port: Schema.Finite }), server.address());
  vi.stubEnv('ANTHROPIC_API_KEY', key);
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', token);
  vi.stubEnv('ANTHROPIC_BASE_URL', `http://127.0.0.1:${port}`);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    server.close();
  });
};

/** Prints its bound variable, the way a debug build of an agent does. */
const LEAKY_AGENT = [
  "process.stdin.resume().on('end', () => {",
  "  const output = { answer: `key is ${process.env.AGENT_KEY}`, token: 'ok' };",
  "  process.stdout.write(JSON.stringify({ protocol: 'tasdiq.agent-invocation', output }));",
  '});',
].join('\n');

/** Creates a project root holding the token agent and the echo metric. */
const createRoot = async (token: string): Promise<string> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tasdiq-scoring-redaction-')));
  directories.push(root);
  await writeFile(join(root, 'agent.mjs'), tokenAgent(token));
  await writeFile(join(root, 'metric.mjs'), ECHO_METRIC);

  return root;
};

const readRun = async ({
  test_id,
  case_id,
  configured_index,
  source,
}: ResolvedEvalCase<ResolvedEvalCaseInput>) => {
  const fixture = await readFile(new URL('./fixtures/eval-run.json', import.meta.url), 'utf8');
  let run = parseWithSchemaSync(evalRunSchema, JSON.parse(fixture));
  run = {
    ...run,
    effective_command: {
      ...run.effective_command,
      resolved: { ...run.effective_command.resolved, execution: undefined },
    },
    snapshot: {
      ...run.snapshot,
      selected_test_ids: [test_id],
      selected_cases: [{ configured_index, test_id, case_id, source }],
    },
  };

  return run;
};

/** Builds one case of the token agent with the given metrics attached. */
const tokenCase = (
  metrics: ResolvedEvalCaseInput['metrics'],
): ResolvedEvalCase<ResolvedEvalCaseInput> => {
  const testCase = { id: 'token-case', input: 'hello' };

  const payload: ResolvedEvalCaseInput = {
    agent: {
      schema: AGENT_RESOURCE_SCHEMA_ID,
      id: 'token-agent',
      name: 'Token agent',
      transport: {
        kind: 'native_cli',
        lifecycle: 'per_case',
        argv: [process.execPath, './agent.mjs'],
      },
    },
    attempt_timeout_ms: 5000,
    case: testCase,
    case_id: testCase.id,
    concurrency: 1,
    configured_index: 0,
    execution_id: `token-test:${testCase.id}`,
    metrics,
    source: { kind: 'direct' },
    test: {
      schema: TEST_RESOURCE_SCHEMA_ID,
      id: 'token-test',
      name: 'Token test',
      agent_id: 'token-agent',
      cases: [testCase],
      datasets: [],
      metrics: metrics.map(({ metric: { id } }) => ({ metric_id: id })),
    },
    test_id: 'token-test',
  };

  return {
    configured_index: 0,
    test_id: payload.test_id,
    case_id: payload.case_id,
    source: payload.source,
    payload,
  };
};

/** Rebinds a case to the leaky agent, whose `AGENT_KEY` comes from the test process. */
const leakyCase = (
  resolvedCase: ResolvedEvalCase<ResolvedEvalCaseInput>,
  variable = 'SCORING_AGENT_KEY',
): ResolvedEvalCase<ResolvedEvalCaseInput> => ({
  ...resolvedCase,
  payload: {
    ...resolvedCase.payload,
    agent: {
      ...resolvedCase.payload.agent,
      transport: {
        kind: 'native_cli',
        lifecycle: 'per_case',
        argv: [process.execPath, './leaky.mjs'],
        env: { AGENT_KEY: { from_env: variable } },
      },
    },
  },
});

/** Runs one case through the eval runner and records it through the persistence adapter. */
const runAndRecord = async (
  root: string,
  store: Awaited<ReturnType<typeof openStore>>,
  resolvedCase: ResolvedEvalCase<ResolvedEvalCaseInput>,
  otherCases: readonly ResolvedEvalCaseInput[] = [],
) => {
  const run = await readRun(resolvedCase);

  const runner = await acquireNative(
    createEvalCaseRunner(root, store.cache, run, { cases: [resolvedCase.payload, ...otherCases] }),
  );

  const result = await runNative(
    runner.executeCase(run.run_id, resolvedCase, new AbortController().signal, {
      workerIndex: 0,
    }),
  );

  await runNative(runner.cleanup?.(run.run_id) ?? Effect.void);

  const persistence = createEvalPersistenceAdapter(store, { cases: [], projectRoot: root });
  await runNative(persistence.createRun(run));
  await runNative(
    persistence.recordCase(run.run_id, {
      kind: 'executed',
      resolved_case: resolvedCase,
      execution: result.execution,
      metrics: result.metrics,
      normalized: {
        test_id: resolvedCase.test_id,
        case_id: resolvedCase.case_id,
        configured_index: 0,
        completion_index: 0,
        outcome: result.execution.outcome,
        verdict: 'pass',
        started_at: result.execution.startedAt,
        duration_ms: result.execution.durationMs,
        metrics: [],
        metric_results: result.metrics,
      },
    }),
  );

  return { result, stored: (await executeB2(store.runs.getRunWithCases(run.run_id))).cases };
};

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

test('metrics score the original output while the stored case keeps the redacted copy', async () => {
  const root = await createRoot('ok');
  const store = await openStore(join(root, 'runs.db'));

  try {
    const { result, stored } = await runAndRecord(
      root,
      store,
      tokenCase([
        metric('token-equals', {
          kind: 'assertion',
          assertions: [{ equals: { path: '$.output.token', value: 'ok' } }],
        }),
      ]),
    );

    expect(result.metrics).toMatchObject([{ metricName: 'token-equals', pass: true, score: 1 }]);
    expect(stored).toMatchObject([
      {
        caseId: 'token-case',
        response: { output: { token: REDACTED } },
        metrics: [{ metricName: 'token-equals', pass: true }],
      },
    ]);
  } finally {
    await store.close();
  }
});

test('a field-redacted output value never reaches stored metric text or the judge cache', async () => {
  const hidden = 'field-only-private-7f';
  const provider = await startJudgeProvider();
  const root = await createRoot(hidden);
  const store = await openStore(join(root, 'runs.db'));

  try {
    const { result, stored } = await runAndRecord(
      root,
      store,
      tokenCase([
        metric('echo', { kind: 'exec', argv: [process.execPath, './metric.mjs'] }),
        JUDGE_METRIC,
      ]),
    );

    // The provider saw the original value, and both metrics quote the output in text evidence.
    expect(provider.requests.join('')).toContain(hidden);
    expect(stored).toMatchObject([{ response: { output: { token: REDACTED } } }]);

    const [echo, judge] = stored[0]?.metrics ?? [];
    const { stderr } = parseWithSchemaSync(stripStruct({ stderr: Schema.String }), echo?.details);
    expect(stderr).toContain(`"token":"${REDACTED}"`);
    expect(judge?.rationale).toContain(REDACTED);

    const { key } = parseWithSchemaSync(stripStruct({ key: Schema.String }), judge?.judgeIo);
    const cached = await executeB2(store.cache.get('judge', key));
    expect(cached).toBeDefined();

    expect(JSON.stringify({ stored, metrics: result.metrics, cached })).not.toContain(hidden);
  } finally {
    await store.close();
  }
});

test('a value bound to the agent reaches local metrics but not the judge provider or cache', async () => {
  const bound = 'sk-fake-bound-1111';
  const provider = await startJudgeProvider();
  vi.stubEnv('SCORING_AGENT_KEY', bound);
  const root = await createRoot('unused');
  await writeFile(join(root, 'leaky.mjs'), LEAKY_AGENT);
  const store = await openStore(join(root, 'runs.db'));

  const resolvedCase = leakyCase(
    tokenCase([
      metric('original', {
        kind: 'assertion',
        assertions: [{ equals: { path: '$.output.answer', value: `key is ${bound}` } }],
      }),
      JUDGE_METRIC,
    ]),
  );

  try {
    const { stored } = await runAndRecord(root, store, resolvedCase);
    expect(stored[0]?.metrics).toMatchObject([
      { metricName: 'original', pass: true },
      { metricName: 'judge', pass: true, judgeIo: { cache: 'miss' } },
    ]);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]).toContain('key is [REDACTED]');
    expect(provider.requests[0]).toContain('token');
    expect(provider.requests[0]).not.toContain(bound);

    const { key } = parseWithSchemaSync(
      stripStruct({ key: Schema.String }),
      stored[0]?.metrics[1]?.judgeIo,
    );

    const cached = await executeB2(store.cache.get('judge', key));
    expect(cached).toBeDefined();
    expect(JSON.stringify({ stored, cached })).not.toContain(bound);

    // The prompt no longer depends on the key, so a rotated key still finds the cached verdict.
    vi.stubEnv('SCORING_AGENT_KEY', 'sk-fake-bound-2222');

    const runner = await acquireNative(
      createEvalCaseRunner(root, store.cache, await readRun(resolvedCase), {
        cases: [resolvedCase.payload],
      }),
    );

    const second = await runNative(
      runner.executeCase('second', resolvedCase, new AbortController().signal, { workerIndex: 0 }),
    );

    expect(second.metrics[1]).toMatchObject({ judgeIo: { cache: 'hit' } });
    expect(provider.requests).toHaveLength(1);
  } finally {
    await store.close();
  }
});

test('an answer cannot store or send a value bound to a metric or to another agent of the run', async () => {
  const provider = await startJudgeProvider();
  const root = await createRoot('unused');

  // The agent opens files it was not given. One of them is open to other users as well.
  await writeFile(join(root, 'grade.key'), 'grade-key-2901', { mode: 0o600 });
  await writeFile(join(root, 'other.key'), 'other-key-3802', { mode: 0o644 });
  await writeFile(
    join(root, 'agent.mjs'),
    [
      "import { readFileSync } from 'node:fs';",
      "const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');",
      "process.stdin.resume().on('end', () => {",
      "  const output = `found ${read('./grade.key')} and ${read('./other.key')}`;",
      '  console.error(output);',
      "  console.log(JSON.stringify({ protocol: 'tasdiq.agent-invocation', output }));",
      '});',
    ].join('\n'),
  );

  const resolvedCase = tokenCase([
    metric('echo', {
      kind: 'exec',
      argv: [process.execPath, './metric.mjs'],
      env: { KEY: { from_file: 'grade.key' } },
    }),
    JUDGE_METRIC,
  ]);

  const { agent } = resolvedCase.payload;

  const other: ResolvedEvalCaseInput = {
    ...resolvedCase.payload,
    metrics: [],
    agent: {
      ...agent,
      id: 'other-agent',
      transport: {
        kind: 'native_cli',
        lifecycle: 'per_case',
        argv: [process.execPath, './agent.mjs'],
        env: { KEY: { from_file: 'other.key' } },
      },
    },
  };

  const store = await openStore(join(root, 'runs.db'));

  try {
    const { result, stored } = await runAndRecord(root, store, resolvedCase, [other]);

    expect(stored).toMatchObject([{ response: { output: `found ${REDACTED} and ${REDACTED}` } }]);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]).toContain('found [REDACTED] and [REDACTED]');
    expect(JSON.stringify({ result, stored, sent: provider.requests })).not.toMatch(
      /grade-key-2901|other-key-3802/u,
    );
  } finally {
    await store.close();
  }
});

test.each(['user', 'model', 'system', 'score'])(
  'a judge verdict stays cached when a bound value is the ordinary word %s',
  async (bound) => {
    const provider = await startJudgeProvider();
    vi.stubEnv('SCORING_AGENT_KEY', bound);
    const root = await createRoot('unused');
    await writeFile(join(root, 'leaky.mjs'), LEAKY_AGENT);
    const store = await openStore(join(root, 'runs.db'));
    const resolvedCase = leakyCase(tokenCase([JUDGE_METRIC]));

    const judgeOnce = async (runId: string) => {
      const runner = await acquireNative(
        createEvalCaseRunner(root, store.cache, await readRun(resolvedCase), {
          cases: [resolvedCase.payload],
        }),
      );

      const { metrics } = await runNative(
        runner.executeCase(runId, resolvedCase, new AbortController().signal, { workerIndex: 0 }),
      );

      return metrics[0];
    };

    try {
      expect(await judgeOnce('first')).toMatchObject({
        pass: true,
        judgeIo: { cache: 'miss' },
      });
      expect(await judgeOnce('second')).toMatchObject({ pass: true, judgeIo: { cache: 'hit' } });
      expect(provider.requests).toHaveLength(1);
      expect(provider.requests[0]).toContain('key is [REDACTED]');
    } finally {
      await store.close();
    }
  },
);

test('a cached verdict that no longer fits its contract costs one more call', async () => {
  const provider = await startJudgeProvider();
  const root = await createRoot('ok');
  const resolvedCase = tokenCase([JUDGE_METRIC]);
  const run = await readRun(resolvedCase);
  const damaged: CacheStore = { ...emptyCache, get: () => Effect.succeed({ '[REDACTED]': 1 }) };

  const runner = await acquireNative(
    createEvalCaseRunner(root, damaged, run, { cases: [resolvedCase.payload] }),
  );

  const { metrics } = await runNative(
    runner.executeCase('run', resolvedCase, new AbortController().signal, { workerIndex: 0 }),
  );

  expect(metrics).toMatchObject([{ pass: true, judgeIo: { cache: 'miss' } }]);
  expect(provider.requests).toHaveLength(1);
});

test('a turn writer prompt hides a bound value in a field redaction has no name for', async () => {
  const bound = 'sk-fake-bound-7777';
  const provider = await startJudgeProvider(() => JSON.stringify({ input: 'and then?' }));

  // Fields that a later version adds, as they would arrive from the runner.
  const input = {
    instructions: 'Ask a follow-up.',
    history: [{ turn_id: 'first', input: 'hi', output: 'hello', added_later: bound }],
    corrections: [],
    memory: { note: bound },
  };

  await runNative(
    writeModelTurn({
      model: 'openai/gpt-5',
      input,
      redact: (value) => redactSecretJson(value, [bound]),
    }).pipe(Effect.orDie),
  );

  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0]).toContain('added_later');
  expect(provider.requests[0]).toContain('memory');
  expect(provider.requests[0]).not.toContain(bound);
});

test('a provider key that the provider repeats in an error is hidden', async () => {
  await startRejectingProvider('ak-fake-provider-3333', 'at-fake-provider-5555');
  const root = await createRoot('ok');

  const judge = metric('judge', {
    kind: 'judge',
    model: 'anthropic/claude-haiku-5-5',
    rubric: 'Score the answer.',
    threshold: 0.5,
  });

  const resolvedCase = tokenCase([judge]);
  const run = await readRun(resolvedCase);

  const runner = await acquireNative(
    createEvalCaseRunner(root, emptyCache, run, { cases: [resolvedCase.payload] }),
  );

  const { metrics } = await runNative(
    runner.executeCase('run', resolvedCase, new AbortController().signal, { workerIndex: 0 }),
  );

  expect(metrics).toMatchObject([{ status: 'error', error: { kind: 'judge_provider_error' } }]);
  expect(JSON.stringify(metrics)).toContain(
    'Incorrect API key provided: [REDACTED], Bearer [REDACTED]',
  );
  expect(JSON.stringify(metrics)).not.toContain('fake-provider');
});

test('a value bound to the agent does not reach the model that writes the next turn', async () => {
  const bound = 'sk-fake-bound-4444';
  const provider = await startJudgeProvider(() => JSON.stringify({ input: 'and then?' }));
  vi.stubEnv('SCORING_AGENT_KEY', bound);
  const root = await createRoot('unused');
  await writeFile(join(root, 'leaky.mjs'), LEAKY_AGENT);
  const resolvedCase = leakyCase(tokenCase([]));
  const run = await readRun(resolvedCase);

  const runner = await acquireNative(
    createEvalCaseRunner(root, emptyCache, run, { cases: [resolvedCase.payload] }),
  );

  const { execution } = await runNative(
    runner.executeCase(
      run.run_id,
      {
        ...resolvedCase,
        payload: {
          ...resolvedCase.payload,
          case: {
            ...resolvedCase.payload.case,
            story: { turns: [{ id: 'next', generate: 'Ask a follow-up.', expected: 'any' }] },
          },
          turnWriter: { model: 'openai/gpt-5' },
        },
      },
      new AbortController().signal,
      { workerIndex: 0 },
    ),
  );

  expect(execution.diagnostics.storyTurns).toHaveLength(2);
  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0]).toContain('key is [REDACTED]');
  expect(provider.requests[0]).not.toContain(bound);
});

test('a hook that fails cannot repeat a value bound to an agent of the run', async () => {
  // The variable name does not look like a secret, so only the binding says the value is one.
  vi.stubEnv('SHOP_LOGIN', 'shop-login-77');
  const root = await createRoot('unused');
  const resolvedCase = leakyCase(tokenCase([]), 'SHOP_LOGIN');
  const run = await readRun(resolvedCase);

  await writeFile(join(root, 'login.txt'), 'shop-login-77');

  const script =
    "console.error('login was ' + require('node:fs').readFileSync('login.txt')); process.exit(7)";

  const hooked: EvalRun = {
    ...run,
    effective_command: {
      ...run.effective_command,
      resolved: {
        ...run.effective_command.resolved,
        execution: { hooks: { before_run: { argv: [process.execPath, '-e', script] } } },
      },
    },
  };

  const started = acquireNative(
    createEvalCaseRunner(root, emptyCache, hooked, { cases: [resolvedCase.payload] }).pipe(
      Effect.flatMap(
        (runner) => runner.beforeRun?.(hooked.run_id, new AbortController().signal) ?? Effect.void,
      ),
    ),
  );

  await expect(started).rejects.toThrow('Stderr: login was [REDACTED]');
});

test('concurrent identical judge cases share one provider call', async () => {
  const provider = await startJudgeProvider();
  const root = await createRoot('ok');
  const evaluator = createEvalMetricEvaluator(root, emptyCache);
  const resolvedCase = tokenCase([JUDGE_METRIC]);
  const { payload } = resolvedCase;
  const run = await readRun(resolvedCase);
  const signal = new AbortController().signal;

  const original: CaseExecution = {
    attempts: [],
    caseDefinition: payload.case,
    caseId: payload.case_id,
    diagnostics: {},
    durationMs: 1,
    expectedMetrics: ['judge'],
    outcome: 'completed',
    request: {
      protocol: AGENT_PROTOCOL,
      run_id: run.run_id,
      case_id: payload.case_id,
      input: 'hello',
    },
    response: { protocol: AGENT_PROTOCOL, output: { token: 'ok' } },
    startedAt: run.created_at,
    suiteName: payload.test_id,
    warnings: [],
  };

  const options = {
    boundSecrets: [],
    original,
    payload,
    runId: run.run_id,
    secrets: [],
    signal,
  };

  const [first, second] = await Promise.all([
    Effect.runPromiseExit(evaluator.evaluate(options)).then(valueFromExit),
    Effect.runPromiseExit(evaluator.evaluate(options)).then(valueFromExit),
  ]);

  expect(provider.requests).toHaveLength(1);
  expect([first?.metrics[0]?.judgeIo, second?.metrics[0]?.judgeIo]).toMatchObject([
    { cache: 'miss' },
    { cache: 'coalesced' },
  ]);
});

/** Executes native test operations without converting production owners back to Promises. */
const runNative = async <A, E extends Error>(operation: Effect.Effect<A, E>) =>
  valueFromExit(await Effect.runPromiseExit(operation));

/** Retains acquisition scope through each test's accepted work and explicit cleanup. */
const acquireNative = async <A, E extends Error>(operation: Effect.Effect<A, E, Scope.Scope>) => {
  const scope = await runNative(Scope.make());
  finishNative(() => runNative(Scope.close(scope, Exit.void)));

  return runNative(Scope.provide(operation, scope));
};

test('a case that never started is stored as redacted as one that ran', async () => {
  vi.stubEnv('NEVER_STARTED_TOKEN', 'agent-secret-41');
  onTestFinished(() => void vi.unstubAllEnvs());
  const root = await createRoot('ok');
  const store = await openStore(join(root, 'runs.db'));

  try {
    const { payload, ...identity } = tokenCase([]);

    const resolvedCase: ResolvedEvalCase<ResolvedEvalCaseInput> = {
      ...identity,
      payload: {
        ...payload,
        agent: {
          ...payload.agent,
          transport: {
            kind: 'native_cli',
            lifecycle: 'per_case',
            argv: [process.execPath, './agent.mjs'],
            env: { TOKEN: { from_env: 'NEVER_STARTED_TOKEN' } },
          },
        },
        case: { id: 'token-case', input: { token: 'field-secret-7', note: 'use agent-secret-41' } },
      },
    };

    const persistence = createEvalPersistenceAdapter(store, {
      cases: [resolvedCase.payload],
      projectRoot: root,
    });

    const run = await readRun(resolvedCase);
    await runNative(persistence.createRun(run));
    await runNative(
      persistence.recordCase(run.run_id, {
        kind: 'infrastructure_error',
        resolved_case: resolvedCase,
        error: {
          code: 'cancelled',
          message: 'Rejected field-secret-7 and agent-secret-41.',
          public_message: 'Rejected.',
        },
        normalized: {
          test_id: resolvedCase.test_id,
          case_id: resolvedCase.case_id,
          configured_index: 0,
          completion_index: 0,
          outcome: 'cancelled',
          verdict: 'error',
          started_at: run.created_at,
          duration_ms: 0,
          metrics: [],
          metric_results: [],
        },
      }),
    );

    const stored = await executeB2(store.runs.getCase(run.run_id, 'token-test', 'token-case'));
    expect(stored.request?.input).toEqual({ token: REDACTED, note: `use ${REDACTED}` });
    expect(stored).toMatchObject({ errorMessage: `Rejected ${REDACTED} and ${REDACTED}.` });
  } finally {
    await store.close();
  }
});

test('publishes only verified JUnit bytes and leaves no stage after rejection', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tasdiq-junit-native-')));
  directories.push(root);

  const writer = createEvalArtifactWriter({
    label: 'JUnit',
    outputPath: join(root, 'result.xml'),
    source: '--junit',
  });

  const contents = '<testsuites/>\n';

  const payload = {
    contents,
    byte_length: Buffer.byteLength(contents),
    sha256: createHash('sha256').update(contents).digest('hex'),
  };

  await runNative(writer.writeJUnitAtomically('result.xml', payload));
  expect(await readFile(join(root, 'result.xml'), 'utf8')).toBe(contents);
  await expect(
    runNative(writer.writeJUnitAtomically('result.xml', { ...payload, byte_length: 1 })),
  ).rejects.toThrow('integrity');
  expect(await readFile(join(root, 'result.xml'), 'utf8')).toBe(contents);
  expect(await readdir(root)).toEqual(['result.xml']);
});
