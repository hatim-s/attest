import type { SliceTotals, EvalSlice, EvalPage } from '../records/dashboard-schemas.js';
import type {
  CaseVerdict,
  RunCoverage,
  RunRecord,
  CaseSummary,
  RunSummary,
} from '../store/types.js';

/** Creates fresh counters for one selected eval, including a known empty selection. */
const emptySliceTotals = (planned: number | null): SliceTotals => ({
  planned,
  recorded: 0,
  passed: 0,
  failed: 0,
  errored: 0,
  skipped: 0,
  metricErrors: 0,
  scored: 0,
  scoreSum: 0,
});

/** Fresh empty run summary shared by projection consumers. */
const emptyRunSummary = (): RunSummary => ({
  totalCases: 0,
  passedCases: 0,
  failedCases: 0,
  errorCases: 0,
  metricErrorCount: 0,
});

/** Run errors include skipped cases; eval coverage retains the distinction. */
const addSliceToRunSummary = (summary: RunSummary, totals: SliceTotals): RunSummary => ({
  totalCases: summary.totalCases + totals.recorded,
  passedCases: summary.passedCases + totals.passed,
  failedCases: summary.failedCases + totals.failed,
  errorCases: summary.errorCases + totals.errored + totals.skipped,
  metricErrorCount: summary.metricErrorCount + totals.metricErrors,
});

/** A case's result in a run. A cancelled case is recorded as an error but has no result. */
const caseCell = <Verdict extends CaseVerdict>({
  outcome,
  verdict,
}: {
  outcome: CaseSummary['outcome'];
  verdict: Verdict;
}): Verdict | 'skipped' => (outcome === 'cancelled' ? 'skipped' : verdict);

/** Adds one case projection using the same rule for snapshots, migration and live writes. */
const addCaseToTotals = (totals: SliceTotals, summary: CaseSummary): SliceTotals => {
  const cell = caseCell(summary);

  return {
    ...totals,
    recorded: totals.recorded + 1,
    passed: totals.passed + Number(cell === 'pass'),
    failed: totals.failed + Number(cell === 'fail'),
    errored: totals.errored + Number(cell === 'error'),
    skipped: totals.skipped + Number(cell === 'skipped'),
    metricErrors: totals.metricErrors + summary.metricCounts.errors,
    scored: totals.scored + Number(summary.score !== undefined),
    scoreSum: totals.scoreSum + (summary.score ?? 0),
  };
};

/** Sums the coverage of a run's evals. One eval with an unknown plan makes the run's unknown. */
const addSliceToRunCoverage = (
  coverage: RunCoverage | undefined,
  totals: SliceTotals,
): RunCoverage => {
  const { planned, recorded, skipped } = coverage ?? { planned: 0, recorded: 0, skipped: 0 };

  return {
    planned: planned === null || totals.planned === null ? null : planned + totals.planned,
    recorded: recorded + totals.recorded,
    skipped: skipped + totals.skipped,
  };
};

/**
 * The one completeness rule, for an eval's slice and for a whole run: every planned case has a
 * result. An errored case is a result that did not pass; a skipped one was cancelled before it had
 * a result. A `failed` run can be complete, because the runtime marks a run failed when a case
 * errors. A cancelled run never is, even when each case finished before the cancel arrived.
 */
const hasEveryResult = (status: RunRecord['status'], coverage: RunCoverage): boolean =>
  status !== 'running' &&
  status !== 'cancelled' &&
  coverage.recorded > 0 &&
  coverage.skipped === 0 &&
  coverage.recorded === coverage.planned;

/** Whether a run has a result for every planned case, or null when its coverage is not stored. */
const isRunComplete = (run: Pick<RunRecord, 'status' | 'coverage'>): boolean | null =>
  run.coverage === undefined || run.coverage.planned === null
    ? null
    : hasEveryResult(run.status, run.coverage);

/** Checks stored counts and derives the slice's state and pass rate from them. */
const toEvalSlice = (
  totals: SliceTotals,
  run: Pick<RunRecord, 'id' | 'createdAt' | 'finishedAt' | 'status' | 'gitBranch' | 'gitSha'>,
  suiteName: string,
): EvalSlice => {
  const notRun = totals.planned === null ? null : totals.planned - totals.recorded;

  if (notRun !== null && notRun < 0)
    throw new RangeError('Recorded cases exceed the planned selection.');

  if (totals.recorded !== totals.passed + totals.failed + totals.errored + totals.skipped)
    throw new RangeError('Slice counts disagree.');

  const common = {
    runId: run.id,
    suiteName,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt ?? null,
    runStatus: run.status,
    gitBranch: run.gitBranch ?? null,
    gitSha: run.gitSha ?? null,
    counts: { ...totals, notRun },
    meanScore: totals.scored === 0 ? null : totals.scoreSum / totals.scored,
  };

  return hasEveryResult(run.status, totals)
    ? { ...common, state: 'complete', passRate: totals.passed / totals.recorded }
    : { ...common, state: run.status === 'running' ? 'running' : 'incomplete', passRate: null };
};

/** Keeps a running slice separate from the last terminal verdict used by overview badges. */
const summarizeEvalSlices = (
  latest: EvalSlice,
  latestComplete: EvalSlice | null,
  latestIncomplete: EvalSlice | null,
): EvalPage['items'][number] => {
  const terminal =
    [latestComplete, latestIncomplete]
      .filter((slice) => slice !== null)
      .sort(
        (a, b) => b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId),
      )[0] ?? null;

  return {
    suiteName: latest.suiteName,
    latest,
    latestComplete,
    latestTerminal: terminal,
    failing:
      terminal === null || terminal.counts.planned === null
        ? null
        : terminal.state !== 'complete' || terminal.counts.failed + terminal.counts.errored > 0,
  };
};

export {
  caseCell,
  emptyRunSummary,
  addSliceToRunSummary,
  addSliceToRunCoverage,
  isRunComplete,
  summarizeEvalSlices,
  emptySliceTotals,
  addCaseToTotals,
  toEvalSlice,
};
