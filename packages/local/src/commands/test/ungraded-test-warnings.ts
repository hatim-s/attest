import type { CliWarning, ProjectResources } from '@attest/contracts';
import {
  expandTestCases,
  hasGradingMetrics,
  resolveGradingMetrics,
  ungradedTestMessage,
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

    const ungraded =
      test.metrics.length === 0 ||
      expandTestCases(test, datasets).some(({ case: testCase }) => {
        const grading = resolveGradingMetrics(test, testCase, metrics);

        return !hasGradingMetrics(grading);
      });

    return ungraded ? [{ code: 'test_has_no_metrics', message: ungradedTestMessage(test.id) }] : [];
  });
};

export { ungradedTestWarnings };
