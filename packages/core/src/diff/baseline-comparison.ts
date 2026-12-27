import type { BaselineComparison } from '@attest/contracts';

import { takeRegressedCases } from '../store/case-lists.js';
import { countChanges } from './change-counts.js';
import type { RunDiff } from './types.js';

/**
 * Sums up a diff for the result of the run that was compared. A case that passed before and errors
 * now is both regressed and newly errored, because `attest diff` calls it regressed.
 */
const toBaselineComparison = ({ summary, transitions }: RunDiff): BaselineComparison => ({
  baseline_run_id: summary.baseRunId,
  counts: summary.counts,
  newly_errored_count: countChanges(transitions).newlyErrored,
  ...takeRegressedCases(
    transitions.flatMap(({ kind, suiteName, caseId }) =>
      kind === 'regressed' ? [{ test_id: suiteName, case_id: caseId }] : [],
    ),
  ),
});

export { toBaselineComparison };
