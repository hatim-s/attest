import * as Effect from 'effect/Effect';
import { performance } from 'node:perf_hooks';

import type { MetricDefinition } from '@tasdiq/contracts';
import type { StoredMetricEvaluation } from '@tasdiq/core';

import { evaluateAssertionMetric, usesJsonSchemaCompiler } from './assertion-engine.js';
import { environmentMetricFailure } from './environment-transport.js';
import { TasdiqMetricError, MetricOperationError } from './errors.js';
import { buildEvaluationDocument } from './evaluation-document.js';
import { executeExecutableMetric, type ExecMetricOptions } from './exec-metric.js';
import { loadJsonSchemaCompiler } from './internal/json-schema-check.js';
import type { JudgeClient } from './judge/judge-client.js';
import type { JudgeCache } from './judge/judge-cache.js';
import { evaluateJudgeMetric } from './judge/judge-metric.js';
import type { RedactPromptValue } from '../model-call/redact-prompt.js';
import {
  evaluatedMetric,
  metricError,
  skippedNoOutput,
  type CompletedMetricContext,
  type MetricContext,
} from './metric-evaluation.js';

/** Configures optional metric edges while keeping assertion evaluation dependency-free. */
type EvaluateMetricsOptions = {
  exec?: Omit<ExecMetricOptions, 'signal'>;
  judgeClient?: JudgeClient;
  judgeTimeoutMs?: number;
  cache?: JudgeCache;
  /** Removes values from a judge prompt that its provider must not get. */
  redactPrompt?: RedactPromptValue;
  signal?: AbortSignal;
};

/** Dispatches one definition by kind; only called once the case has scoreable output. */
const evaluateMetric = (
  definition: MetricDefinition,
  context: CompletedMetricContext,
  options: EvaluateMetricsOptions,
): Effect.Effect<StoredMetricEvaluation, Error> =>
  Effect.gen(function* () {
    if (definition.type === 'assertion') {
      // Ajv loads only for a definition with an object JSON Schema.
      const jsonSchema = usesJsonSchemaCompiler(definition.assert)
        ? yield* loadJsonSchemaCompiler
        : undefined;

      const result = yield* Effect.try({
        try: () =>
          evaluateAssertionMetric(definition, buildEvaluationDocument(context), jsonSchema),
        catch: (cause) => {
          // Authored regex and schema configuration failures are metric diagnostics. Other throws are defects.
          if (cause instanceof TasdiqMetricError) return cause;

          if (cause instanceof SyntaxError)
            return new MetricOperationError({ reason: 'foreign', cause });
          throw cause;
        },
      });

      return evaluatedMetric(definition, result, 0);
    }

    if (definition.type === 'exec') {
      return yield* executeExecutableMetric(definition, context, {
        ...options.exec,
        signal: options.signal,
      });
    }

    if (options.judgeClient === undefined) {
      return metricError(
        definition,
        {
          code: 'judge_provider_error',
          message:
            'Judge metric requires a configured judgeClient; create one with createTanstackJudgeClient().',
        },
        0,
      );
    }

    return yield* evaluateJudgeMetric(definition, context, {
      client: options.judgeClient,
      cache: options.cache,
      timeoutMs: options.judgeTimeoutMs,
      signal: options.signal,
      redact: options.redactPrompt,
    });
  });

/**
 * Evaluates a case's metrics sequentially in definition order. Determinism wins over per-case latency;
 * parallelism belongs to the runner's case-level pool where ordering stays observable.
 */
const evaluateMetrics = (
  definitions: MetricDefinition[],
  context: MetricContext,
  options: EvaluateMetricsOptions = {},
): Effect.Effect<StoredMetricEvaluation[], Error> =>
  Effect.gen(function* () {
    const { execution } = context;

    if (execution.outcome !== 'completed') {
      return definitions.map((definition) => skippedNoOutput(definition, execution));
    }

    const completed = { caseDefinition: context.caseDefinition, execution };
    const evaluations: StoredMetricEvaluation[] = [];

    for (const definition of definitions) {
      const startedAt = performance.now();

      const evaluation = yield* evaluateMetric(definition, completed, options).pipe(
        Effect.catchCauseFilter(environmentMetricFailure, (error) =>
          Effect.succeed(
            metricError(
              definition,
              {
                code: error instanceof TasdiqMetricError ? error.code : 'internal_error',
                message: error.message,
                details: error instanceof TasdiqMetricError ? error.details : undefined,
              },
              performance.now() - startedAt,
            ),
          ),
        ),
      );

      evaluations.push(evaluation);
    }

    return evaluations;
  });

export { evaluateMetrics, type EvaluateMetricsOptions };
