import type { RunComparison } from '@tasdiq/contracts';
import { changePhrase } from '@tasdiq/core';

import { renderChangedCases } from './render-changed-cases.js';

/** Most cases the human output names for each kind of change. */
const LISTED_CASE_LIMIT = 20;

const percent = (rate: number): string => `${(rate * 100).toFixed(1)}%`;

/** Renders the pass rate change, the case counts, and the cases that regressed or were fixed. */
const renderRunComparison = (comparison: RunComparison): string => {
  const {
    baseline_run_id: baseline,
    candidate_run_id: candidate,
    cases,
    counts,
    coverage,
  } = comparison;

  const newlyErrored = cases.filter(
    ({ baseline_verdict: before, candidate_verdict: after }) =>
      after === 'error' && before !== undefined && before !== 'error',
  ).length;

  const changed = (change: 'fixed' | 'regressed'): string[] => {
    const all = cases.filter(({ kind }) => kind === change);

    return renderChangedCases({
      change,
      cases: all.slice(0, LISTED_CASE_LIMIT),
      omitted: Math.max(0, all.length - LISTED_CASE_LIMIT),
      listCommand: `tasdiq diff ${baseline} ${candidate} --output json`,
    });
  };

  return [
    `Diff ${baseline} → ${candidate}: ${changePhrase({ counts, newlyErrored })}`,
    ...changed('regressed'),
    ...changed('fixed'),
    `  pass rate: ${percent(comparison.baseline_pass_rate)} → ${percent(comparison.candidate_pass_rate)}`,
    `  added: ${counts.added}`,
    `  removed: ${counts.removed}`,
    `  flaky suspects: ${comparison.flaky_suspect_count}`,
    ...(coverage === undefined
      ? []
      : [
          `  compared: ${coverage.shared_cases} shared cases, ${coverage.baseline_only_cases} only in the baseline, ${coverage.candidate_only_cases} only in the candidate`,
        ]),
  ].join('\n');
};

export { renderRunComparison };
