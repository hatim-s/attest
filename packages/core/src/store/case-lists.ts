import * as Struct from 'effect/Struct';
import {
  FAILING_CASE_LIMIT,
  REGRESSED_CASE_LIMIT,
  type BaselineComparison,
  type FailingCase,
  type FailingCaseList,
  type MetricOutcomes,
  type SampledCaseList,
} from '@tasdiq/contracts';

import type { StoredStoryTurn } from './internal/record-schema.js';
import { createMetricNamer } from './metric-names.js';
import type { StoredMetricEvaluation } from './types.js';

/** Together the lists take 12 of the 16 KiB one event may hold, so the final result fits. */
const FAILING_CASE_BYTES = 8 * 1024;

const SAMPLED_CASE_BYTES = 2.5 * 1024;

const REGRESSED_CASE_BYTES = 1.5 * 1024;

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

/** One finished case of a run, whether it passed or not. */
type FinishedCase = {
  test_id: string;
  case_id: string;
  configured_index: number;
  verdict: 'pass' | FailingCase['verdict'];
  input_excerpt?: string | undefined;
  metrics?: MetricOutcomes | undefined;
  reason?: string | undefined;
};

/**
 * Lists the cases that did not pass in configured order, bounded to what one event can carry.
 * Scores go before a case does, because the reason already says what failed, and then the inputs do.
 * A case without a reason has nothing to say, so it is only counted.
 */
const toFailingCaseList = (finished: readonly FinishedCase[]): FailingCaseList => {
  const limits = { count: FAILING_CASE_LIMIT, bytes: FAILING_CASE_BYTES };
  const failing = finished.filter(({ verdict }) => verdict !== 'pass');

  const cases = failing
    .toSorted((left, right) => left.configured_index - right.configured_index)
    .flatMap(({ test_id, case_id, verdict, input_excerpt, metrics, reason }): FailingCase[] => {
      if (verdict === 'pass' || reason === undefined) return [];
      let entry: FailingCase = { test_id, case_id, verdict, reason };

      // Failure details must be plain JSON, which has no `undefined`.
      if (input_excerpt !== undefined) entry = { ...entry, input_excerpt };

      if (metrics !== undefined) entry = { ...entry, metrics };

      return [entry];
    });

  const withoutScores = cases.map((entry) => Struct.omit(entry, ['metrics']));
  const withoutInputs = withoutScores.map((entry) => Struct.omit(entry, ['input_excerpt']));
  const wanted = Math.min(cases.length, limits.count);
  const versions = [cases, withoutScores].map((entries) => takeWithin(entries, limits));

  const listed =
    versions.find(({ length }) => length === wanted) ?? takeWithin(withoutInputs, limits);

  return { failing_cases: listed, omitted_failing_cases: failing.length - listed.length };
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

/** Bounds the case ids that regressed since a baseline in the same way. */
const takeRegressedCases = (
  cases: BaselineComparison['regressed_cases'],
): Pick<BaselineComparison, 'omitted_regressed_cases' | 'regressed_cases'> => {
  const listed = takeWithin(cases, { count: REGRESSED_CASE_LIMIT, bytes: REGRESSED_CASE_BYTES });

  return { regressed_cases: listed, omitted_regressed_cases: cases.length - listed.length };
};

/**
 * Keeps the score and verdict of each metric, or the kind of its error, and drops its text. The
 * stored turns of a story say which turn each metric graded.
 */
const toMetricOutcomes = (
  metrics: readonly StoredMetricEvaluation[],
  storyTurns: readonly StoredStoryTurn[] | undefined,
): MetricOutcomes => {
  const nameMetric = createMetricNamer(storyTurns);

  return metrics.map((metric) => {
    const name = nameMetric(metric.metricName);

    return metric.status === 'evaluated'
      ? { ...name, status: metric.status, score: metric.score, pass: metric.pass }
      : { ...name, status: metric.status, kind: metric.error.kind };
  });
};

export { takeRegressedCases, toFailingCaseList, toMetricOutcomes, toSampledCaseList };
