import type { EvalSlice } from '@attest/core/records';
import { expect, it } from 'vitest';
import { runChange, runResult, shownLifecycle, wholeRunResult } from '../run-verdict.js';

const counts = { planned: 4, recorded: 4, failed: 0, errored: 0, skipped: 0, metricErrors: 0 };

const base = {
  suiteName: 'refunds',
  createdAt: '2026-11-01T00:00:00.000Z',
  finishedAt: '2026-11-01T00:01:00.000Z',
  runStatus: 'completed',
  gitBranch: null,
  gitSha: null,
  meanScore: null,
} as const;

const complete = (runId: string, passed: number): EvalSlice => ({
  ...base,
  runId,
  state: 'complete',
  passRate: passed / 4,
  counts: { ...counts, passed, failed: 4 - passed, notRun: 0, scored: 0, scoreSum: 0 },
});

const partial = (runId: string, state: 'running' | 'incomplete'): EvalSlice => ({
  ...base,
  runId,
  state,
  runStatus: state === 'running' ? 'running' : 'cancelled',
  passRate: null,
  counts: { ...counts, recorded: 1, passed: 1, notRun: 3, scored: 0, scoreSum: 0 },
});

it('compares passes with the newest complete slice and skips partial ones', () => {
  const older = {
    items: [
      partial('r4', 'running'),
      partial('r3', 'incomplete'),
      complete('r2', 2),
      complete('r1', 4),
    ],
  };

  expect(runChange(complete('r5', 3), older)).toEqual({
    kind: 'compared',
    previousRunId: 'r2',
    delta: 1,
  });
  expect(runChange(complete('r5', 1), older)).toMatchObject({ previousRunId: 'r2', delta: -1 });
});

it('never compares a slice without a pass rate', () => {
  expect(runChange(partial('r5', 'running'), { items: [complete('r1', 4)] })).toBeNull();
  expect(runChange(partial('r5', 'incomplete'), { items: [complete('r1', 4)] })).toBeNull();
});

it('tells a first complete slice from one whose baseline is past the page read', () => {
  expect(runChange(complete('r2', 4), { items: [partial('r1', 'incomplete')] })).toEqual({
    kind: 'none',
  });
  expect(
    runChange(complete('r2', 4), { items: [partial('r1', 'incomplete')], nextCursor: 'more' }),
  ).toEqual({ kind: 'beyond', read: 1 });
});

it('reports errors beside failures once every planned case has a result', () => {
  const slice = complete('r1', 1);

  expect(
    runResult({
      ...slice,
      runStatus: 'failed',
      counts: { ...slice.counts, failed: 2, errored: 1 },
    }),
  ).toBe('1 of 4 passed, 2 failed, 1 errored');
  expect(runResult({ ...partial('r2', 'incomplete'), runStatus: 'failed' })).toBe(
    'Stopped after 1 of 4',
  );
});

it('calls a run failed only when a planned case has no result', () => {
  expect(shownLifecycle('failed', [complete('r1', 1)])).toBeNull();
  expect(shownLifecycle('failed', undefined)).toBeNull();
  expect(shownLifecycle('failed', [complete('r1', 1), partial('r1', 'incomplete')])).toBe('failed');
  expect(shownLifecycle('failed', [])).toBe('failed');
  expect(shownLifecycle('cancelled', [partial('r1', 'incomplete')])).toBe('cancelled');
});

it('gives a whole run a result only when its stored coverage is complete', () => {
  const summary = {
    totalCases: 3,
    passedCases: 1,
    failedCases: 1,
    errorCases: 1,
    metricErrorCount: 0,
  };

  const coverage = { planned: 3, recorded: 3, skipped: 0 };

  expect(wholeRunResult({ status: 'failed', summary, coverage })).toBe(
    '1 of 3 passed, 1 failed, 1 errored',
  );
  expect(wholeRunResult({ status: 'cancelled', summary, coverage })).toBeNull();
  expect(wholeRunResult({ status: 'failed', summary, coverage: { ...coverage, skipped: 1 } })).toBe(
    null,
  );
  expect(wholeRunResult({ status: 'completed', summary })).toBeNull();
});

it('leaves skipped cases out of how far a run got', () => {
  const stopped = partial('r1', 'incomplete');

  expect(
    runResult({
      ...stopped,
      runStatus: 'failed',
      counts: { ...stopped.counts, planned: 1, passed: 0, skipped: 1, notRun: 0 },
    }),
  ).toBe('Stopped after 0 of 1');
});
