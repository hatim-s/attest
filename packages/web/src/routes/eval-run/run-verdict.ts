import type { EvalRunPage, EvalSlice, RunRecord, RunStatus } from '@attest/core/records';
import { isRunComplete } from '@attest/core/analytics';
import {
  resultCounts,
  troubleCounts,
  type CountPart,
} from '../../components/meters/proportions.js';

/**
 * Which complete slice of the same eval this run is compared with. `none` means the eval has no
 * earlier complete slice; `beyond` means none in the `read` slices fetched before
 * this one, with older ones left unread.
 */
type RunChange =
  { kind: 'none' } | { kind: 'beyond'; read: number } | { kind: 'compared'; previousRunId: string };

/**
 * Finds the newest complete slice before a complete one. `older` is this eval's page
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

  return { kind: 'compared', previousRunId: previous.runId };
};

/**
 * The run's headline in words. Only a complete slice reports "N of M passed"; any other slice
 * says how far it got, so lifecycle never reads as a verdict. A skipped case is recorded but has
 * no result, so it never counts towards how far the run got.
 */
const runHeadline = (slice: EvalSlice): string => {
  const { passed, skipped, planned } = slice.counts;
  const recorded = slice.counts.recorded - skipped;
  const of = planned === null ? '' : ` of ${planned}`;

  if (slice.state === 'complete') return `${passed} of ${recorded} passed`;

  if (slice.state === 'running') return `${recorded}${of} finished`;

  if (slice.runStatus === 'cancelled') return `Cancelled after ${recorded}${of}`;

  if (slice.runStatus === 'failed') return `Stopped after ${recorded}${of}`;

  return `${recorded}${of} recorded`;
};

/** The counts after the headline. Failures and errors are the only hot parts. */
const runCounts = (slice: EvalSlice): CountPart[] => {
  const { passed, notRun } = slice.counts;

  return [
    ...(slice.state === 'complete' ? [] : [{ text: `${passed} passed`, hot: false }]),
    ...troubleCounts(slice.counts),
    ...(notRun !== null && notRun > 0
      ? [{ text: `${notRun} ${slice.state === 'running' ? 'to go' : 'not run'}`, hot: false }]
      : []),
  ];
};

/** The run's result on one line: "13 of 24 passed, 7 failed, 4 errored". */
const runResult = (slice: EvalSlice): string =>
  slice.state === 'complete'
    ? resultCounts(slice.counts, slice.counts.recorded)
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

/** The totals of a run that is complete by the stored coverage, else null. */
const wholeRunResult = (run: Pick<RunRecord, 'status' | 'summary' | 'coverage'>): string | null => {
  if (run.summary === undefined || isRunComplete(run) !== true) return null;

  const { totalCases, passedCases, failedCases, errorCases } = run.summary;

  return resultCounts(
    { passed: passedCases, failed: failedCases, errored: errorCases, skipped: 0 },
    totalCases,
  );
};

export {
  runChange,
  runHeadline,
  runCounts,
  runResult,
  shownLifecycle,
  wholeRunResult,
  type RunChange,
};
