import type { MetricOutcomes } from '@attest/contracts';

type CaseLine = {
  test_id: string;
  case_id: string;
  verdict: 'pass' | 'fail' | 'error';
  metrics?: MetricOutcomes;
  reason?: string;
};

const renderScore = (metric: MetricOutcomes[number]): string =>
  `${metric.name} ${metric.status === 'evaluated' ? Number(metric.score.toFixed(3)) : 'error'}`;

/** Renders one case as an indented line: its verdict, then its scores, then its reason. */
const renderCaseLine = ({ test_id, case_id, verdict, metrics = [], reason }: CaseLine): string =>
  [
    `  ${verdict.toUpperCase().padEnd(5)}`,
    `${test_id}/${case_id}`,
    ...(metrics.length === 0 ? [] : [`[${metrics.map(renderScore).join(', ')}]`]),
    ...(reason === undefined ? [] : [reason]),
  ].join('  ');

export { renderCaseLine, type CaseLine };
