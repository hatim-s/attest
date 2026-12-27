import type { EvalRunPage, EvalSlice, RunRecord, RunStatus } from '@attest/core/records';
import { plannedSuiteCases } from '@attest/core/records';

/**
 * How this run's passes compare with the previous complete slice of the same eval. `none` means
 * the eval has no earlier complete slice; `beyond` means none in the `read` slices fetched before
 * this one, with older ones left unread.
 */
type RunChange =
  | { kind: 'none' }
  | { kind: 'beyond'; read: number }
  | { kind: 'compared'; previousRunId: string; delta: number };

type SummaryPart = { text: string; hot: boolean };

/**
 * Compares a complete slice with the newest complete slice before it. `older` is this eval's page
 * of slices created before this run, newest first. A running or incomplete slice has no pass rate,
 * so it is never compared and never serves as the baseline.
 */
const runChange = (slice: EvalSlice, older: EvalRunPage): RunChange | null => {
  if (slice.state !== 'complete') return null;

  const previous = older.items.find(
    (candidate) => candidate.state === 'complete' && candidate.runId !== slice.runId,
  );

  if (previous === undefined)
    return older.nextCursor === undefined
      ? { kind: 'none' }
      : { kind: 'beyond', read: older.items.length };

  return {
    kind: 'compared',
    previousRunId: previous.runId,
    delta: slice.counts.passed - previous.counts.passed,
  };
};

/**
 * The run's headline in words. Only a complete slice reports "N of M passed"; any other slice
 * says how far it got, so lifecycle never reads as a verdict.
 */
const runHeadline = (slice: EvalSlice): string => {
  const { passed, recorded, planned } = slice.counts;
  const of = planned === null ? '' : ` of ${planned}`;

  if (slice.state === 'complete') return `${passed} of ${recorded} passed`;

  if (slice.state === 'running') return `${recorded}${of} finished`;

  if (slice.runStatus === 'cancelled') return `Cancelled after ${recorded}${of}`;

  if (slice.runStatus === 'failed') return `Stopped after ${recorded}${of}`;

  return `${recorded}${of} recorded`;
};

/** The counts after the headline. Failures and errors are the only hot parts. */
const runCounts = (slice: EvalSlice): SummaryPart[] => {
  const { passed, failed, errored, skipped, notRun } = slice.counts;

  return [
    { text: slice.state === 'complete' ? '' : `${passed} passed`, hot: false },
    { text: failed > 0 ? `${failed} failed` : '', hot: true },
    { text: errored > 0 ? `${errored} errored` : '', hot: true },
    { text: skipped > 0 ? `${skipped} skipped` : '', hot: false },
    {
      text:
        notRun !== null && notRun > 0
          ? `${notRun} ${slice.state === 'running' ? 'to go' : 'not run'}`
          : '',
      hot: false,
    },
  ].filter((part) => part.text !== '');
};

/** The run's result on one line: "13 of 24 passed, 7 failed, 4 errored". */
const runResult = (slice: EvalSlice): string =>
  slice.state === 'complete'
    ? [runHeadline(slice), ...runCounts(slice).map((part) => part.text)].join(', ')
    : runHeadline(slice);

/**
 * The lifecycle word a page shows for a run, or null when its result says enough. The runtime
 * marks a run `failed` when any case errored, so a failed run whose evals are all complete did not
 * stop early. `slices` is undefined while they load; then a failed run shows no word yet.
 */
const shownLifecycle = (
  status: RunStatus,
  slices: readonly Pick<EvalSlice, 'state'>[] | undefined,
): RunStatus | null => {
  if (status !== 'failed') return status;

  if (slices === undefined) return null;

  return slices.length > 0 && slices.every((slice) => slice.state === 'complete') ? null : status;
};

/**
 * The totals of a whole run that has a result for every planned case, else null. The stored
 * summary counts a cancelled case as an error, so a cancelled run is never complete here.
 */
const wholeRunResult = (run: RunRecord): string | null => {
  if (run.status === 'running' || run.status === 'cancelled' || run.summary === undefined)
    return null;

  const { totalCases, passedCases, failedCases, errorCases } = run.summary;

  if (run.status === 'failed') {
    const planned = plannedSuiteCases(run.schemaId, run.configJson);

    if (planned === null || [...planned.values()].reduce((sum, n) => sum + n, 0) !== totalCases)
      return null;
  }

  return [
    `${passedCases} of ${totalCases} passed`,
    ...(failedCases > 0 ? [`${failedCases} failed`] : []),
    ...(errorCases > 0 ? [`${errorCases} errored`] : []),
  ].join(', ');
};

export {
  runChange,
  runHeadline,
  runCounts,
  runResult,
  shownLifecycle,
  wholeRunResult,
  type RunChange,
  type SummaryPart,
};
