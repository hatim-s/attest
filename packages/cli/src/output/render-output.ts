import type { RunComparison } from '@attest/contracts';

const percent = (rate: number): string => `${(rate * 100).toFixed(1)}%`;

/** Renders the pass rate change and case counts. */
const renderRunComparison = (comparison: RunComparison): string => {
  const { counts, coverage } = comparison;

  return [
    `Diff ${comparison.baseline_run_id} → ${comparison.candidate_run_id}`,
    `  pass rate: ${percent(comparison.baseline_pass_rate)} → ${percent(comparison.candidate_pass_rate)}`,
    `  regressed: ${counts.regressed}`,
    `  fixed: ${counts.fixed}`,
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
