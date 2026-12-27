import type { TestCase } from '@tasdiq/contracts';

/** Lists override references by case-relative path for mutation errors and semantic diffs. */
const caseMetricReferences = (testCase: TestCase) => {
  const list = (overrides: TestCase['metric_overrides'], prefix: string) =>
    (overrides ?? []).map(({ metric_id: id }, index) => ({
      id,
      path: `${prefix}/metric_overrides/${index}`,
    }));

  return [
    ...list(testCase.metric_overrides, ''),
    ...(testCase.story?.turns.flatMap((turn, index) =>
      list(turn.metric_overrides, `/story/turns/${index}`),
    ) ?? []),
  ];
};

export { caseMetricReferences };
