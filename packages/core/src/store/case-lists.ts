import {
  FAILING_CASE_LIMIT,
  type FailingCase,
  type FailingCaseList,
  type MetricOutcomes,
  type SampledCaseList,
} from '@attest/contracts';

import type { StoredMetricEvaluation } from './types.js';

/** Together the two lists take 12 of the 16 KiB one event may hold, so the final result fits. */
const FAILING_CASE_BYTES = 8 * 1024;

const SAMPLED_CASE_BYTES = 4 * 1024;

const SAMPLED_CASE_LIMIT = 100;

const encoder = new TextEncoder();

/** Takes entries from the front until either limit is reached. */
const takeWithin = <Entry>(
  entries: readonly Entry[],
  limits: { count: number; bytes: number },
): Entry[] => {
  const taken: Entry[] = [];
  let bytes = 0;

  for (const entry of entries.slice(0, limits.count)) {
    bytes += encoder.encode(JSON.stringify(entry)).byteLength;

    if (bytes > limits.bytes) break;
    taken.push(entry);
  }

  return taken;
};

/**
 * Bounds the cases that did not pass to what one event can carry, keeping the given order. Scores
 * go before a case does, because the reason already says what failed.
 */
const toFailingCaseList = (cases: readonly FailingCase[]): FailingCaseList => {
  const limits = { count: FAILING_CASE_LIMIT, bytes: FAILING_CASE_BYTES };
  const scored = takeWithin(cases, limits);

  const listed =
    scored.length === Math.min(cases.length, limits.count)
      ? scored
      : takeWithin(
          cases.map(({ test_id, case_id, verdict, reason }) => ({
            test_id,
            case_id,
            verdict,
            reason,
          })),
          limits,
        );

  return { failing_cases: listed, omitted_failing_cases: cases.length - listed.length };
};

/** Bounds the case ids a sample picked in the same way. */
const toSampledCaseList = (
  cases: readonly { test_id: string; case_id: string }[],
): SampledCaseList => {
  const listed = takeWithin(
    cases.map(({ test_id, case_id }) => ({ test_id, case_id })),
    { count: SAMPLED_CASE_LIMIT, bytes: SAMPLED_CASE_BYTES },
  );

  return { sampled_cases: listed, omitted_sampled_cases: cases.length - listed.length };
};

/** Keeps the score and verdict of each metric, or the kind of its error, and drops its text. */
const toMetricOutcomes = (metrics: readonly StoredMetricEvaluation[]): MetricOutcomes =>
  metrics.map((metric) =>
    metric.status === 'evaluated'
      ? { name: metric.metricName, status: metric.status, score: metric.score, pass: metric.pass }
      : { name: metric.metricName, status: metric.status, kind: metric.error.kind },
  );

export { toFailingCaseList, toMetricOutcomes, toSampledCaseList };
