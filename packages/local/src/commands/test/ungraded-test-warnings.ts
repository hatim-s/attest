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

    return expandTestCases(test, datasets).flatMap(({ case: testCase }) => {
      const grading = resolveGradingMetrics(test, testCase, metrics);

      return hasGradingMetrics(grading)
        ? []
        : [{ code: 'case_disables_metrics', ...ungradedTestDiagnostic(test, testCase) }];
    });
  });
};

export { ungradedTestWarnings };
