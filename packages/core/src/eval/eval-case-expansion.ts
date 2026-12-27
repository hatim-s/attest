import {
  type EvalRunSelectedCase,
  type MetricResource,
  type TestCase,
  type TestResource,
} from '@tasdiq/contracts';

import { contentHash } from '../internal/canonical-json.js';

import { EvalResolutionError } from './resolution-project.js';
import type { ResolutionProject } from './resolution-project.js';

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

type ResolvedEvalMetric = {
  metric: MetricResource;
  threshold?: number;
};

type ExpandedCase = {
  case: TestCase;
  source: EvalRunSelectedCase['source'];
};

const duplicateValues = (values: readonly string[]): string[] => {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  values.forEach((value) => (seen.has(value) ? duplicates.add(value) : seen.add(value)));

  return [...duplicates].sort();
};

/** Confirms the loaded project carries every hash an eval snapshot records. */
const assertSnapshotHashes = (project: ResolutionProject): void => {
  if (!SHA256_PATTERN.test(project.projectHash)) {
    throw new EvalResolutionError(
      'project_invalid',
      'The loaded project is missing its canonical project hash.',
    );
  }

  const hashFailures: { id: string; resource_type: string }[] = [];
  const { contentHashes } = project;

  const hasAuthoredHash = (resourceType: 'agents' | 'metrics' | 'tests', id: string): boolean =>
    SHA256_PATTERN.test(contentHashes[resourceType][id] ?? '');

  project.agents.forEach(({ id }) => {
    if (!hasAuthoredHash('agents', id)) hashFailures.push({ id, resource_type: 'agent' });
  });
  project.tests.forEach(({ id }) => {
    if (!hasAuthoredHash('tests', id)) hashFailures.push({ id, resource_type: 'test' });
  });
  project.metrics.forEach(({ id }) => {
    if (!hasAuthoredHash('metrics', id)) hashFailures.push({ id, resource_type: 'metric' });
  });
  project.datasets.forEach(({ metadata: { id } }) => {
    const hashes = contentHashes.datasets[id];

    if (
      hashes === undefined ||
      !SHA256_PATTERN.test(hashes.data) ||
      !SHA256_PATTERN.test(hashes.metadata)
    ) {
      hashFailures.push({ id, resource_type: 'dataset' });
    }
  });

  if (hashFailures.length > 0) {
    throw new EvalResolutionError(
      'project_invalid',
      'The loaded project is missing canonical content hashes required for an eval snapshot.',
      { details: { resources: hashFailures } },
    );
  }
};

/** Expands direct cases first, then attached dataset rows in authored attachment/row order. */
const expandTestCases = (
  test: TestResource,
  datasetsById: ReadonlyMap<string, ResolutionProject['datasets'][number]>,
): ExpandedCase[] => {
  const expanded: ExpandedCase[] = test.cases.map((testCase) => ({
    case: testCase,
    source: { kind: 'direct' },
  }));

  test.datasets.forEach((attachment) => {
    const dataset = datasetsById.get(attachment.dataset_id);

    if (dataset === undefined) {
      throw new EvalResolutionError(
        'project_invalid',
        `Test ${test.id} references missing dataset ${attachment.dataset_id}.`,
        { details: { dataset_id: attachment.dataset_id, test_id: test.id } },
      );
    }

    dataset.cases.forEach((testCase) => {
      const tags = new Set(testCase.tags ?? []);

      if (attachment.tags?.some((tag) => !tags.has(tag)) === true) return;
      expanded.push({
        case: testCase,
        source: { kind: 'dataset', dataset_id: attachment.dataset_id },
      });
    });
  });

  const collisions = duplicateValues(expanded.map(({ case: testCase }) => testCase.id));

  if (collisions.length > 0) {
    throw new EvalResolutionError(
      'project_invalid',
      `Test ${test.id} has duplicate resolved case ids.`,
      {
        details: { case_ids: collisions, test_id: test.id },
      },
    );
  }

  return expanded;
};

/** Resolves attached metric definitions and applies case enable/threshold overrides in test order. */
const resolveMetrics = (
  test: TestResource,
  testCase: TestCase,
  metricsById: ReadonlyMap<string, MetricResource>,
  turnOverrides?: TestCase['metric_overrides'],
): ResolvedEvalMetric[] => {
  const resolved = new Map(
    test.metrics.map(({ metric_id, threshold }) => [
      metric_id,
      { metric: metricsById.get(metric_id), threshold },
    ]),
  );

  for (const [metricId, value] of resolved) {
    if (value.metric === undefined) {
      throw new EvalResolutionError(
        'project_invalid',
        `Test ${test.id} references missing metric ${metricId}.`,
        {
          details: { metric_id: metricId, test_id: test.id },
        },
      );
    }
  }

  const overrides = new Map(
    testCase.metric_overrides?.map((override) => [override.metric_id, override]),
  );

  for (const override of turnOverrides ?? []) {
    const base = overrides.get(override.metric_id);
    overrides.set(override.metric_id, { ...base, ...override });
  }

  overrides.forEach((override) => {
    const current = resolved.get(override.metric_id);

    if (current === undefined || current.metric === undefined) {
      throw new EvalResolutionError(
        'project_invalid',
        `Case ${testCase.id} references metric ${override.metric_id} that is not attached to test ${test.id}.`,
        { details: { case_id: testCase.id, metric_id: override.metric_id, test_id: test.id } },
      );
    }

    if (override.enabled === false) {
      resolved.delete(override.metric_id);

      return;
    }

    resolved.set(override.metric_id, {
      metric: current.metric,
      threshold: override.threshold ?? current.threshold,
    });
  });

  return [...resolved.values()].map(({ metric, threshold }) => {
    const result: ResolvedEvalMetric = { metric: metric! };

    if (threshold !== undefined) result.threshold = threshold;

    return result;
  });
};

/** Resolves the metrics for the initial prompt and each follow-up that will run. */
const resolveGradingMetrics = (
  test: TestResource,
  testCase: TestCase,
  metricsById: ReadonlyMap<string, MetricResource>,
  firstTurnOnly?: boolean,
) => ({
  metrics: resolveMetrics(test, testCase, metricsById),
  storyMetrics: firstTurnOnly
    ? undefined
    : testCase.story?.turns.map((turn) =>
        resolveMetrics(test, testCase, metricsById, turn.metric_overrides),
      ),
});

/** A story can be graded by metrics from any executed turn. */
const hasGradingMetrics = ({
  metrics,
  storyMetrics,
}: ReturnType<typeof resolveGradingMetrics>): boolean =>
  metrics.length > 0 || storyMetrics?.some((group) => group.length > 0) === true;

/** Distinguishes a missing test metric from overrides that disable grading for one case. */
const ungradedTestDiagnostic = (test: TestResource, testCase?: TestCase) => {
  const attachHint = `Attach a grading metric with tasdiq test edit ${test.id} --add-metric <id>.`;

  if (test.metrics.length === 0 || testCase === undefined)
    return {
      message: `Test ${test.id} has no metrics, so nothing would be checked.`,
      hint: `Attach one with tasdiq test edit ${test.id} --add-metric <id>.`,
    };

  const overrides = [
    ...(testCase.metric_overrides ?? []),
    ...(testCase.story?.turns.flatMap(({ metric_overrides }) => metric_overrides ?? []) ?? []),
  ];

  return overrides.some(({ enabled }) => enabled === false)
    ? {
        message: `Case ${test.id}/${testCase.id} has no grading metric after applying metric_overrides.`,
        hint: `Run \`tasdiq show test ${test.id}\` to review the attached metrics, then enable one in the case or turn overrides.`,
      }
    : { message: `Case ${test.id}/${testCase.id} has no grading metric.`, hint: attachHint };
};

/** Generates a move-stable logical execution id from project, test, and authored case identity. */
const createExecutionId = (projectId: string, testId: string, caseId: string): string =>
  contentHash({ case_id: caseId, project_id: projectId, test_id: testId });

export {
  assertSnapshotHashes,
  createExecutionId,
  expandTestCases,
  hasGradingMetrics,
  resolveGradingMetrics,
  resolveMetrics,
  ungradedTestDiagnostic,
  type ResolvedEvalMetric,
};
