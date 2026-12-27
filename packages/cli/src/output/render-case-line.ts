import type { CaseResult, MetricOutcomes } from '@tasdiq/contracts';
import { formatScore } from '@tasdiq/core';

import { toTerminalLine } from '../commands/shared/terminal-text.js';

type CaseLine = {
  test_id: string;
  case_id: string;
  verdict: CaseResult['verdict'];
  input_excerpt?: string;
  metrics?: MetricOutcomes;
  reason?: string;
};

const renderScore = (metric: MetricOutcomes[number]): string =>
  `${metric.turn_id === undefined ? '' : `${metric.turn_id}/`}${metric.metric_id} ${metric.status === 'evaluated' ? formatScore(metric.score) : 'error'}`;

/**
 * Drops the metrics that had no output to score. The case names the agent failure, and a metric
 * listed beside it reads as one that failed itself.
 */
const attemptedMetrics = (metrics: MetricOutcomes): MetricOutcomes =>
  metrics.filter((metric) => metric.status !== 'error' || metric.kind !== 'skipped_no_output');

/**
 * Renders one case as an indented line: its verdict, then its scores, then its reason. A case that
 * did not pass has its input on a second line.
 */
const renderCaseLine = ({
  test_id,
  case_id,
  verdict,
  input_excerpt,
  metrics = [],
  reason,
}: CaseLine): string => {
  const scores = attemptedMetrics(metrics).map(renderScore);

  const line = [
    `  ${verdict.toUpperCase().padEnd(5)}`,
    toTerminalLine(`${test_id}/${case_id}`),
    ...(scores.length === 0 ? [] : [`[${scores.join(', ')}]`]),
    ...(reason === undefined ? [] : [toTerminalLine(reason)]),
  ].join('  ');

  return verdict === 'pass' || input_excerpt === undefined
    ? line
    : `${line}\n         input: ${toTerminalLine(input_excerpt)}`;
};

export { renderCaseLine, type CaseLine };
