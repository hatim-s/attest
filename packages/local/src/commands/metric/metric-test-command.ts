import * as Effect from 'effect/Effect';
import * as Struct from 'effect/Struct';
import type { StoredMetricEvaluation } from '@tasdiq/core';
import type { MetricContext } from '@tasdiq/runtime';
import { redactTransportText } from '@tasdiq/executor/invoke';

import { LocalError, classifyForeignFailure } from '../../errors/index.js';
import { redactProbeValue } from '../agent/adapter/evidence-redaction.js';
import { evaluateMetricResource } from '../eval/eval-metric-runner.js';
import { loadCommandProject } from '../project/load-command-project.js';
import { findResource } from '../shared/resource-lookup.js';
import { readMetricTestFixture } from './authoring/index.js';

type MetricReadCommandOptions = {
  metricId?: string;
  project?: string;
  workingDirectory: string;
};

type MetricTestCommandOptions = MetricReadCommandOptions & {
  fixture: string;
  readStdin: () => Promise<string>;
  signal?: AbortSignal;
};

/**
 * Drops the timing, so repeated fixture runs produce identical results, and the stored name, which
 * the result gives as `metric_id`.
 */
const toEvidence = (evaluation: StoredMetricEvaluation) =>
  Struct.omit(evaluation, ['durationMs', 'metricName']);

/** Tests assertions or trusted argv locally; judge and HTTP definitions remain inspection-only. */
const runMetricTestCommand = Effect.fn('runMetricTestCommand')(function* (
  options: MetricTestCommandOptions,
) {
  const loaded = yield* loadCommandProject(options);
  const metric = yield* findResource('metric', loaded.metrics, options.metricId ?? '');

  const fixture = yield* readMetricTestFixture(
    options.fixture,
    options.workingDirectory,
    options.readStdin,
  );

  if (metric.definition.kind === 'judge' || metric.definition.kind === 'http') {
    return {
      operation: 'metric-test' as const,
      projectHashBefore: loaded.projectHash,
      projectHashAfter: loaded.projectHash,
      result: {
        metric_id: metric.id,
        kind: metric.definition.kind,
        fixture_valid: true as const,
        executed: false as const,
        reason: 'external_execution_not_supported' as const,
      },
    };
  }

  let caseDefinition: MetricContext['caseDefinition'] = {
    id: fixture.case.id,
    input: fixture.case.input,
  };

  if (fixture.case.expected !== undefined) {
    caseDefinition = { ...caseDefinition, expected: fixture.case.expected };
  }

  if (fixture.case.params !== undefined) {
    caseDefinition = { ...caseDefinition, params: fixture.case.params };
  }

  const context: MetricContext = {
    caseDefinition,
    execution: {
      outcome: 'completed',
      output: fixture.output,
      trace: fixture.trace,
      artifacts: [...(fixture.artifacts ?? [])],
    },
  };

  const { evaluation, secrets } = yield* evaluateMetricResource({
    context,
    definition: metric.definition,
    id: metric.id,
    projectRoot: loaded.root,
    signal: options.signal,
  }).pipe(Effect.mapError(classifyForeignFailure));

  const redacted = redactProbeValue(toEvidence(evaluation), secrets);

  if (evaluation.status === 'error') {
    const isMissingCredential = evaluation.error.kind === 'missing_credentials';

    return yield* new LocalError(
      'metric_infrastructure_failed',
      `Metric test failed: ${redactTransportText(evaluation.error.message, secrets)}`,
      {
        path: '<metric-id>',
        hint: isMissingCredential
          ? 'Then test the metric again.'
          : '`details.evaluation` in the JSON output has the stderr. Repair the metric or its environment, then test it again.',
        retryable: isMissingCredential ? false : undefined,
        details: { evaluation: redacted },
      },
    );
  }

  const passed = evaluation.status === 'evaluated' ? evaluation.pass : false;

  return {
    operation: 'metric-test' as const,
    projectHashBefore: loaded.projectHash,
    projectHashAfter: loaded.projectHash,
    result: {
      metric_id: metric.id,
      kind: metric.definition.kind,
      fixture_valid: true as const,
      executed: true as const,
      matched: passed === fixture.expected_pass,
      expected_pass: fixture.expected_pass,
      actual_pass: passed,
      evaluation: redacted,
    },
  };
});

export { runMetricTestCommand, type MetricTestCommandOptions };
