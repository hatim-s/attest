import { valueFromExit } from '@tasdiq/executor/lifecycle';
import { foreign } from '../../internal/operation.js';
import { parseWithSchemaSync } from '@tasdiq/contracts';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';

import { deferred } from '../../../_tests_/support/deferred.js';
import { TasdiqMetricError } from '../../errors.js';
import type { CompletedMetricContext } from '../../metric-evaluation.js';
import type { JudgeMetricDefinition } from '../../metric-definitions.js';
import type { JudgeCache } from '../judge-cache.js';
import type { JudgeClient } from '../judge-client.js';
import type { JudgeOutcome, JudgeRecord } from '../judge-outcome-schema.js';
import { evaluateJudgeMetric } from '../judge-metric.js';
import { buildJudgePrompt } from '../rubric-prompt.js';
import { TestFailure } from '../../../_tests_/support/test-failure.js';

const definition: JudgeMetricDefinition = {
  name: 'correctness',
  type: 'judge',
  model: 'anthropic/claude-sonnet-5',
  rubric: 'Score correctness from 0 to 1.',
};

const context: CompletedMetricContext = {
  caseDefinition: { id: 'capital', input: { question: 'Capital?' }, expected: 'Paris' },
  execution: { outcome: 'completed', output: 'Paris', trace: null, artifacts: [] },
};

const record: JudgeRecord = {
  request: {
    model: definition.model,
    system: 'system',
    user: 'user',
    params: { stream: false },
  },
  rawResponse: { score: 0.7, rationale: 'Acceptable.' },
  usage: { inputTokens: 10, outputTokens: 4 },
  attempts: [
    {
      rawResponse: { score: 0.7, rationale: 'Acceptable.' },
      usage: { inputTokens: 10, outputTokens: 4 },
    },
  ],
};

const verdict = (score: number): JudgeOutcome => ({
  verdict: { score, rationale: 'Scripted.' },
  record,
});

/** Returns scripted outcomes in order; an error entry fails that call. */
const scriptedClient = (
  scripts: Array<JudgeOutcome | TasdiqMetricError>,
): JudgeClient & { calls: number } => {
  const client = {
    calls: 0,
    scoreRubric: () =>
      Effect.suspend(() => {
        client.calls += 1;

        const script =
          scripts.shift() ?? new TestFailure({ message: 'No scripted judge outcome remains.' });

        return script instanceof Error ? Effect.fail(script) : Effect.succeed(script);
      }),
  };

  return client;
};

/** An in-memory cache that counts writes and can fail its first read. */
const memoryCache = (options: { failFirstRead?: boolean; failWrites?: boolean } = {}) => {
  const entries = new Map<string, JudgeOutcome>();

  const cache: JudgeCache & { reads: number; writes: number } = {
    reads: 0,
    writes: 0,
    get: (key) =>
      foreign(() => {
        cache.reads += 1;

        if (options.failFirstRead === true && cache.reads === 1) {
          return Promise.reject(new TestFailure({ message: 'cache offline' }));
        }

        return Promise.resolve(entries.get(key));
      }),
    set: (key, outcome) =>
      foreign(() => {
        if (options.failWrites === true)
          return Promise.reject(new TestFailure({ message: 'cache offline' }));
        cache.writes += 1;
        entries.set(key, outcome);

        return Promise.resolve();
      }),
  };

  return cache;
};

describe('evaluateJudgeMetric', () => {
  it('uses the default threshold and records every attempt plus usage', async () => {
    const retryRecord: JudgeRecord = {
      ...record,
      rawResponse: { score: 0.5, rationale: 'At the boundary.' },
      attempts: [
        { rawResponse: '{"score":"invalid"}', usage: { inputTokens: 8 }, error: 'Invalid score.' },
        { rawResponse: { score: 0.5, rationale: 'At the boundary.' } },
      ],
    };

    const client = scriptedClient([
      { verdict: { score: 0.5, rationale: 'At the boundary.' }, record: retryRecord },
    ]);

    await expect(
      Effect.runPromiseExit(evaluateJudgeMetric(definition, context, { client })).then(
        valueFromExit,
      ),
    ).resolves.toMatchObject({
      status: 'evaluated',
      score: 0.5,
      pass: true,
      rationale: 'At the boundary.',
      details: { usage: { inputTokens: 10, outputTokens: 4 } },
      judgeIo: { rawResponse: retryRecord.rawResponse, attempts: retryRecord.attempts },
    });
  });

  it('hides a value in a prompt field that redaction has no name for', async () => {
    const secret = 'sk-fake-bound-1111';
    const prompts: string[] = [];

    const client: JudgeClient = {
      scoreRubric: (request) => {
        prompts.push(buildJudgePrompt(request).user);

        return Effect.succeed(verdict(1));
      },
    };

    // A field that a later version adds to a story turn, as it would arrive from the runner.
    const turn = { turn_id: 'first', input: 'hi', output: 'hello', added_later: { note: secret } };

    const evaluation = await Effect.runPromiseExit(
      evaluateJudgeMetric(
        definition,
        {
          ...context,
          execution: {
            ...context.execution,
            story: { turn_id: 'first', turn_index: 0, history: [turn] },
          },
        },
        {
          client,
          redact: (value) =>
            parseWithSchemaSync(
              Schema.Json,
              JSON.parse(JSON.stringify(value).replaceAll(secret, 'HIDDEN')),
            ),
        },
      ),
    ).then(valueFromExit);

    expect(evaluation).toMatchObject({ status: 'evaluated' });
    expect(prompts.join('')).toContain('"added_later"');
    expect(prompts.join('')).toContain('HIDDEN');
    expect(prompts.join('')).not.toContain(secret);
  });

  it('honors an explicit threshold without inventing a passing score', async () => {
    const evaluation = await Effect.runPromiseExit(
      evaluateJudgeMetric({ ...definition, threshold: 0.8 }, context, {
        client: scriptedClient([verdict(0.7)]),
      }),
    ).then(valueFromExit);

    expect(evaluation).toMatchObject({ status: 'evaluated', score: 0.7, pass: false });
  });

  it('uses cached judge evidence without calling the provider', async () => {
    const client = scriptedClient([verdict(1)]);
    const cache = memoryCache();

    const seeded = await Effect.runPromiseExit(
      evaluateJudgeMetric(definition, context, { client, cache }),
    ).then(valueFromExit);

    const cached = await Effect.runPromiseExit(
      evaluateJudgeMetric(definition, context, { client, cache }),
    ).then(valueFromExit);

    expect(client.calls).toBe(1);
    expect(seeded).toMatchObject({ status: 'evaluated', judgeIo: { cache: 'miss' } });
    expect(cached).toMatchObject({ status: 'evaluated', judgeIo: { cache: 'hit' } });
  });

  it('coalesces concurrent identical cached calls while applying each metric threshold', async () => {
    const provider = deferred<JudgeOutcome>();

    const client: JudgeClient & { calls: number } = {
      calls: 0,
      scoreRubric: () =>
        foreign(() => {
          client.calls += 1;

          return provider.promise;
        }),
    };

    const cache = memoryCache();

    const pending = Array.from({ length: 32 }, (_, index) =>
      Effect.runPromiseExit(
        evaluateJudgeMetric(
          { ...definition, name: `correctness-${index}`, threshold: index === 0 ? 0.8 : 0.6 },
          context,
          { client, cache },
        ),
      ).then(valueFromExit),
    );

    await Promise.resolve();
    provider.resolve(verdict(0.7));
    const [first, ...rest] = await Promise.all(pending);

    expect(client.calls).toBe(1);
    expect(cache.writes).toBe(1);
    expect(first).toMatchObject({ pass: false, judgeIo: { cache: 'miss' } });

    for (const evaluation of rest) {
      expect(evaluation).toMatchObject({ pass: true, judgeIo: { cache: 'coalesced' } });
    }

    // Each metric owns a copy of the shared evidence, so hooks cannot mutate another's record.
    expect(first?.judgeIo).not.toBe(rest[0]?.judgeIo);
  });

  it('does not coalesce calls when the cache is disabled', async () => {
    const client = scriptedClient([verdict(0.7), verdict(0.7)]);

    const evaluations = await Promise.all([
      Effect.runPromiseExit(evaluateJudgeMetric(definition, context, { client })).then(
        valueFromExit,
      ),
      Effect.runPromiseExit(evaluateJudgeMetric(definition, context, { client })).then(
        valueFromExit,
      ),
    ]);

    expect(client.calls).toBe(2);

    for (const evaluation of evaluations) {
      expect(evaluation.judgeIo).not.toHaveProperty('cache');
    }
  });

  it('isolates in-flight calls by client, cache, signal, and timeout identity', async () => {
    const provider = deferred<JudgeOutcome>();
    let calls = 0;

    const createClient = (): JudgeClient => ({
      scoreRubric: () =>
        foreign(() => {
          calls += 1;

          return provider.promise;
        }),
    });

    const client = createClient();
    const cache = memoryCache();
    const signal = new AbortController().signal;

    const pending = [
      { client, cache, signal, timeoutMs: 100 },
      { client: createClient(), cache, signal, timeoutMs: 100 },
      { client, cache: memoryCache(), signal, timeoutMs: 100 },
      { client, cache, signal: new AbortController().signal, timeoutMs: 100 },
      { client, cache, signal, timeoutMs: 200 },
    ].map((options) =>
      Effect.runPromiseExit(evaluateJudgeMetric(definition, context, options)).then(valueFromExit),
    );

    await Promise.resolve();
    provider.resolve(verdict(0.7));

    await expect(Promise.all(pending)).resolves.toHaveLength(5);
    expect(calls).toBe(5);
  });

  it('shares cancellation only between callers using the same signal', async () => {
    const controller = new AbortController();
    let calls = 0;

    const client: JudgeClient = {
      scoreRubric: (_request, options) =>
        foreign(() => {
          calls += 1;

          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => reject(new TestFailure({ message: 'aborted' })),
              {
                once: true,
              },
            );
          });
        }),
    };

    const cache = memoryCache();

    const pending = [
      Effect.runPromiseExit(
        evaluateJudgeMetric(definition, context, { client, cache, signal: controller.signal }),
      ).then(valueFromExit),
      Effect.runPromiseExit(
        evaluateJudgeMetric(definition, context, { client, cache, signal: controller.signal }),
      ).then(valueFromExit),
    ];

    await Promise.resolve();
    controller.abort();
    const evaluations = await Promise.all(pending);

    expect(calls).toBe(1);
    expect(cache.writes).toBe(0);

    for (const evaluation of evaluations) {
      expect(evaluation).toMatchObject({
        status: 'error',
        error: { kind: 'metric_cancelled', message: 'Judge evaluation was cancelled.' },
      });
    }
  });

  it('does not cache a failed provider call and retries it later', async () => {
    const firstCall = deferred<JudgeOutcome>();
    const client = scriptedClient([]);
    client.scoreRubric = () =>
      foreign(() => {
        client.calls += 1;

        return client.calls === 1 ? firstCall.promise : Promise.resolve(verdict(0.7));
      });

    const cache = memoryCache();

    const failures = [
      Effect.runPromiseExit(evaluateJudgeMetric(definition, context, { client, cache })).then(
        valueFromExit,
      ),
      Effect.runPromiseExit(evaluateJudgeMetric(definition, context, { client, cache })).then(
        valueFromExit,
      ),
    ];

    await Promise.resolve();
    firstCall.reject(new Error('provider unavailable'));

    for (const failure of await Promise.all(failures)) {
      expect(failure).toMatchObject({ status: 'error', error: { kind: 'judge_provider_error' } });
    }

    expect(cache.writes).toBe(0);

    await expect(
      Effect.runPromiseExit(evaluateJudgeMetric(definition, context, { client, cache })).then(
        valueFromExit,
      ),
    ).resolves.toMatchObject({ status: 'evaluated', judgeIo: { cache: 'miss' } });
    expect(client.calls).toBe(2);
    expect(cache.writes).toBe(1);
  });

  it('shares a failed cache lookup with joined callers and retries it later', async () => {
    const client = scriptedClient([verdict(0.7)]);
    const cache = memoryCache({ failFirstRead: true });

    const failures = await Promise.all([
      Effect.runPromiseExit(evaluateJudgeMetric(definition, context, { client, cache })).then(
        valueFromExit,
      ),
      Effect.runPromiseExit(evaluateJudgeMetric(definition, context, { client, cache })).then(
        valueFromExit,
      ),
    ]);

    expect(cache.reads).toBe(1);
    expect(client.calls).toBe(0);

    for (const failure of failures) {
      expect(failure).toMatchObject({ status: 'error', error: { kind: 'judge_provider_error' } });
    }

    await expect(
      Effect.runPromiseExit(evaluateJudgeMetric(definition, context, { client, cache })).then(
        valueFromExit,
      ),
    ).resolves.toMatchObject({ status: 'evaluated', judgeIo: { cache: 'miss' } });
  });

  it('continues with a provider result when advisory cache writes fail', async () => {
    const cache = memoryCache({ failWrites: true });

    await expect(
      Effect.runPromiseExit(
        evaluateJudgeMetric(definition, context, { client: scriptedClient([verdict(0.7)]), cache }),
      ).then(valueFromExit),
    ).resolves.toMatchObject({ status: 'evaluated', judgeIo: { cache: 'miss' } });
  });

  it.each([
    ['judge_provider_error', 'provider unavailable'],
    ['judge_unparseable_response', 'Judge response remained unparseable after one retry.'],
  ] as const)('keeps the %s code and its judge record without a score', async (code, message) => {
    const client = scriptedClient([new TasdiqMetricError(code, message, { details: record })]);

    const evaluation = await Effect.runPromiseExit(
      evaluateJudgeMetric(definition, context, { client }),
    ).then(valueFromExit);

    expect(evaluation).toMatchObject({
      status: 'error',
      error: { kind: code, message },
      details: { rawResponse: record.rawResponse },
    });
    expect(evaluation).not.toHaveProperty('score');
  });

  it('maps an aborted signal to metric_cancelled without calling the provider', async () => {
    const client = scriptedClient([verdict(1)]);
    const controller = new AbortController();
    controller.abort();

    const evaluation = await Effect.runPromiseExit(
      evaluateJudgeMetric(definition, context, {
        client,
        signal: controller.signal,
      }),
    ).then(valueFromExit);

    expect(evaluation).toMatchObject({ status: 'error', error: { kind: 'metric_cancelled' } });
    expect(client.calls).toBe(0);
  });
});
