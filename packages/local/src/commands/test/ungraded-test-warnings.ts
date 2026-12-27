import type { CliWarning, ProjectResources } from '@attest/contracts';
import {
  expandTestCases,
  hasGradingMetrics,
  resolveGradingMetrics,
  ungradedTestDiagnostic,
} from '@attest/core';

/** Identifies tests that would admit a case without any grading. */
const ungradedTestWarnings = (
  project: ProjectResources,
  testIds?: readonly string[],
): CliWarning[] => {
  const datasets = new Map(project.datasets.map((dataset) => [dataset.metadata.id, dataset]));
  const metrics = new Map(project.metrics.map((metric) => [metric.id, metric]));

  return project.tests.flatMap((test) => {
    if (testIds !== undefined && !testIds.includes(test.id)) return [];

    if (test.metrics.length === 0)
      return [{ code: 'test_has_no_metrics', ...ungradedTestDiagnostic(test) }];

    const cases = expandTestCases(test, datasets);

    const ungraded = cases.filter(
      ({ case: testCase }) => !hasGradingMetrics(resolveGradingMetrics(test, testCase, metrics)),
    );

    const first = ungraded[0]?.case;

    if (first === undefined) return [];
    const { hint } = ungradedTestDiagnostic(test, first);

    return [
      {
        code: 'cases_without_grading',
        message: `${ungraded.length} of ${cases.length} cases in test ${test.id} have no grading metric, first: case ${first.id}.`,
        hint,
      },
    ];
  });
};

export { ungradedTestWarnings };
