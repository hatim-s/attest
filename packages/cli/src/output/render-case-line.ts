import type { MetricOutcomes } from '@attest/contracts';
import { formatScore } from '@attest/core';

import { toTerminalLine } from '../commands/shared/terminal-text.js';

type CaseLine = {
  test_id: string;
  case_id: string;
  verdict: 'pass' | 'fail' | 'error';
  metrics?: MetricOutcomes;
  reason?: string;
};

const renderScore = (metric: MetricOutcomes[number]): string =>
  `${toTerminalLine(metric.name)} ${metric.status === 'evaluated' ? formatScore(metric.score) : 'error'}`;

/**
 * Drops the metrics that had no output to score. The case names the agent failure, and a metric
 * listed beside it reads as one that failed itself.
 */
const attemptedMetrics = (metrics: MetricOutcomes): MetricOutcomes =>
  metrics.filter((metric) => metric.status !== 'error' || metric.kind !== 'skipped_no_output');

/** Renders one case as an indented line: its verdict, then its scores, then its reason. */
const renderCaseLine = ({ test_id, case_id, verdict, metrics = [], reason }: CaseLine): string => {
  const scores = attemptedMetrics(metrics).map(renderScore);

  return [
    `  ${verdict.toUpperCase().padEnd(5)}`,
    toTerminalLine(`${test_id}/${case_id}`),
    ...(scores.length === 0 ? [] : [`[${scores.join(', ')}]`]),
    ...(reason === undefined ? [] : [toTerminalLine(reason)]),
  ].join('  ');
};

export { renderCaseLine, type CaseLine };
