import { expect, it } from 'vitest';

import { projectDiffMetrics } from '../case-summary.js';
import type { StoredStoryTurn } from '../internal/record-schema.js';
import type { StoredMetricEvaluation } from '../types.js';

const polite: StoredMetricEvaluation = {
  metricName: 'polite',
  kind: 'assertion',
  status: 'evaluated',
  score: 1,
  pass: true,
};

const storyTurn = (index: number): StoredStoryTurn => ({
  turn_id: `t${index}`,
  turn_index: index,
  path: `turns/${index}.json`,
  verdict: 'pass',
  ended_by: 'output',
  output: 'ok',
  metrics: [polite],
  artifacts: [],
  started_at: '2026-12-27T00:00:00.000Z',
  duration_ms: 1,
});

it('lists the metrics of a story in the order of its turns', () => {
  const turns = Array.from({ length: 11 }, (_, index) => storyTurn(index));

  // A store returns the names in text order, where `10:` comes before `2:`.
  const metrics = turns
    .map(({ turn_index }) => ({
      metricName: `${turn_index}:polite`,
      status: 'evaluated' as const,
      score: 1,
      pass: true,
    }))
    .toSorted((left, right) => (left.metricName < right.metricName ? -1 : 1));

  expect(projectDiffMetrics(metrics, turns).map(({ turnId }) => turnId)).toEqual(
    turns.map(({ turn_id }) => turn_id),
  );
});
