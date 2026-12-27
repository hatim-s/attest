import { valueFromExit } from '@attest/executor/lifecycle';
import * as Effect from 'effect/Effect';
import { fileURLToPath } from 'node:url';

import type { MetricDefinition } from '@attest/contracts';
import { describe, expect, it } from 'vitest';

import { evaluateMetrics } from '../evaluate-metrics.js';
import { loadJsonSchemaCompilerFrom } from '../internal/json-schema-check.js';
import type { MetricContext } from '../metric-evaluation.js';

const context: MetricContext = {
  caseDefinition: { id: 'capital', input: { question: 'Capital?' }, expected: 'Paris' },
  execution: { outcome: 'completed', output: 'Paris', trace: null, artifacts: [] },
};

const judgeDefinition = {
  model: 'anthropic/claude-sonnet-5',
  rubric: 'Score correctness from 0 to 1.',
};

describe('evaluateMetrics', () => {
  it('preserves definition order across assertion, exec, and unconfigured judge kinds', async () => {
    const executableFixture = fileURLToPath(
      new URL('./fixtures/exec-metric/result.mjs', import.meta.url),
    );

    const definitions: MetricDefinition[] = [
      {
        name: 'assert-first',
        type: 'assertion',
        assert: [{ equals: { path: '$.output', value: 'Paris' } }],
      },
      { name: 'exec-second', type: 'exec', command: [process.execPath, executableFixture] },
      { name: 'judge-third', type: 'judge', ...judgeDefinition },
    ];

    const evaluations = await Effect.runPromiseExit(evaluateMetrics(definitions, context)).then(
      valueFromExit,
    );

    expect(evaluations.map((evaluation) => evaluation.metricName)).toEqual([
      'assert-first',
      'exec-second',
      'judge-third',
    ]);
    expect(evaluations[0]).toMatchObject({ status: 'evaluated', pass: true });
    expect(evaluations[1]).toMatchObject({ status: 'evaluated', pass: true });
    expect(evaluations[2]).toMatchObject({
      status: 'error',
      error: { kind: 'judge_provider_error' },
    });
    expect(evaluations[2]?.status === 'error' ? evaluations[2].error.message : '').toContain(
      'judgeClient',
    );

    for (const evaluation of evaluations) {
      expect(evaluation.durationMs).toEqual(expect.any(Number));
      expect(evaluation.durationMs).toBeGreaterThanOrEqual(0);
    }
  });

  it('applies the same no-output skip semantics to every metric kind', async () => {
    const definitions: MetricDefinition[] = [
      { name: 'assertion', type: 'assertion', assert: [{ exists: { path: '$.output' } }] },
      { name: 'exec', type: 'exec', command: ['must-not-run'] },
      { name: 'judge', type: 'judge', ...judgeDefinition },
    ];

    const evaluations = await Effect.runPromiseExit(
      evaluateMetrics(definitions, {
        ...context,
        execution: { outcome: 'invocation_error', trace: null },
      }),
    ).then(valueFromExit);

    expect(evaluations).toHaveLength(3);

    for (const evaluation of evaluations) {
      expect(evaluation).toMatchObject({ status: 'error', error: { kind: 'skipped_no_output' } });
    }
  });

  it('explains an agent-error skip differently from a missing-output skip', async () => {
    const [evaluation] = await Effect.runPromiseExit(
      evaluateMetrics(
        [{ name: 'answer-exists', type: 'assertion', assert: [{ exists: { path: '$.output' } }] }],
        { ...context, execution: { outcome: 'agent_error', trace: null } },
      ),
    ).then(valueFromExit);

    expect(evaluation).toMatchObject({ status: 'error', error: { kind: 'skipped_no_output' } });
    expect(evaluation?.status === 'error' && evaluation.error.message).toContain('error envelope');
  });

  it('isolates unexpected assertion exceptions and continues with later metrics', async () => {
    const definitions: MetricDefinition[] = [
      {
        name: 'invalid-regex',
        type: 'assertion',
        assert: [{ regex: { path: '$.output', pattern: '[' } }],
      },
      {
        name: 'later-assertion',
        type: 'assertion',
        assert: [{ equals: { path: '$.output', value: 'Paris' } }],
      },
    ];

    const evaluations = await Effect.runPromiseExit(evaluateMetrics(definitions, context)).then(
      valueFromExit,
    );

    expect(evaluations).toMatchObject([
      { metricName: 'invalid-regex', status: 'error', error: { kind: 'internal_error' } },
      { metricName: 'later-assertion', status: 'evaluated', pass: true },
    ]);
  });

  it('maps invalid JSON Schema configuration to its typed metric error', async () => {
    const evaluations = await Effect.runPromiseExit(
      evaluateMetrics(
        [
          {
            name: 'invalid-schema',
            type: 'assertion',
            assert: [
              {
                json_schema: {
                  path: '$.output',
                  schema: { type: 'not-a-json-schema-type' },
                },
              },
            ],
          },
        ],
        context,
      ),
    ).then(valueFromExit);

    expect(evaluations).toMatchObject([
      { status: 'error', error: { kind: 'invalid_json_schema' } },
    ]);
  });

  it('loads Ajv on demand and validates JSON Schema checks', async () => {
    const schema = { type: 'string', minLength: 6 };

    const definitions: MetricDefinition[] = [
      {
        name: 'valid-output',
        type: 'assertion',
        assert: [{ json_schema: { path: '$.output', schema: { type: 'string' } } }],
      },
      {
        name: 'short-output',
        type: 'assertion',
        assert: [{ all: [{ json_schema: { path: '$.output', schema } }] }],
      },
    ];

    const evaluations = await Effect.runPromiseExit(evaluateMetrics(definitions, context)).then(
      valueFromExit,
    );

    expect(evaluations).toMatchObject([
      { metricName: 'valid-output', status: 'evaluated', pass: true },
      {
        metricName: 'short-output',
        status: 'evaluated',
        pass: false,
        details: {
          checks: [
            {
              passed: false,
              combinator: 'all',
              children: [
                {
                  passed: false,
                  reason:
                    'value at $.output failed JSON Schema validation: data must NOT have fewer than 6 characters',
                },
              ],
            },
          ],
        },
      },
    ]);
  });

  it('reports a failed Ajv import as the JSON Schema metric error', async () => {
    const missing = new Error('ajv is not installed');

    const exit = await Effect.runPromiseExit(
      loadJsonSchemaCompilerFrom(() => Promise.reject(missing)),
    );

    expect(exit).toMatchObject({
      _tag: 'Failure',
      cause: {
        reasons: [
          {
            error: {
              code: 'invalid_json_schema',
              message:
                'Could not load the JSON Schema validator (ajv): ajv is not installed. Reinstall Attest.',
              cause: missing,
            },
          },
        ],
      },
    });
  });
});
