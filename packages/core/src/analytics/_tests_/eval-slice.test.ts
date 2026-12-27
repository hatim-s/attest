import { describe, expect, it } from 'vitest';
import type { RunRecord } from '../../store/types.js';
import {
  addSliceToRunCoverage,
  emptySliceTotals,
  isRunComplete,
  toEvalSlice,
  summarizeEvalSlices,
} from '../eval-slice.js';

const run: RunRecord = {
  id: 'run',
  schemaId: 'legacy',
  configHash: 'hash',
  configJson: '{}',
  createdAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:01:00.000Z',
  status: 'failed',
};

const recorded = { ...emptySliceTotals(2), recorded: 2, passed: 1, failed: 1 };

describe('eval completeness', () => {
  it('allows a complete slice inside a failed multi-eval run', () => {
    expect(toEvalSlice(recorded, run, 'good')).toMatchObject({
      state: 'complete',
      passRate: 0.5,
      runStatus: 'failed',
    });
  });
  it('completes a slice whose cases errored and counts them as not passed', () => {
    const errored = toEvalSlice({ ...recorded, failed: 0, errored: 1 }, run, 'bad');

    expect(errored).toMatchObject({ state: 'complete', passRate: 0.5 });
    expect(summarizeEvalSlices(errored, errored, null).failing).toBe(true);
    expect(
      toEvalSlice({ ...recorded, passed: 0, failed: 0, errored: 2 }, run, 'bad'),
    ).toMatchObject({ state: 'complete', passRate: 0 });
  });
  it('keeps a slice incomplete when a case errored and another never ran', () => {
    expect(
      toEvalSlice({ ...recorded, planned: 3, failed: 0, errored: 1 }, run, 'bad'),
    ).toMatchObject({ state: 'incomplete', passRate: null });
  });
  it('keeps partial, skipped, unknown and empty coverage honest', () => {
    for (const totals of [
      { ...recorded, planned: 3 },
      { ...recorded, planned: null },
      emptySliceTotals(0),
      { ...recorded, failed: 0, skipped: 1 },
    ])
      expect(toEvalSlice(totals, run, 'test').passRate).toBeNull();
    expect(
      toEvalSlice(recorded, { ...run, status: 'running', finishedAt: undefined }, 'test').state,
    ).toBe('running');
    expect(() => toEvalSlice({ ...recorded, planned: 1 }, run, 'test')).toThrow('exceed');
  });
  it('never completes a cancelled run, even when every case has a result', () => {
    expect(toEvalSlice(recorded, { ...run, status: 'cancelled' }, 'test')).toMatchObject({
      state: 'incomplete',
      passRate: null,
    });
    expect(
      isRunComplete({ status: 'cancelled', coverage: { planned: 2, recorded: 2, skipped: 0 } }),
    ).toBe(false);
  });
  it('judges a whole run by the summed coverage of its evals', () => {
    const whole = [recorded, recorded].reduce(addSliceToRunCoverage, undefined);
    const skipped = addSliceToRunCoverage(whole, { ...recorded, failed: 0, skipped: 1 });
    const unknown = addSliceToRunCoverage(whole, { ...recorded, planned: null });

    expect(isRunComplete({ status: 'failed', coverage: whole })).toBe(true);
    expect(isRunComplete({ status: 'failed', coverage: skipped })).toBe(false);
    expect(isRunComplete({ status: 'completed', coverage: unknown })).toBeNull();
    expect(isRunComplete({ status: 'completed' })).toBeNull();
  });
});

it('keeps a running latest slice from replacing the last terminal verdict', () => {
  const complete = toEvalSlice(recorded, run, 'test');

  const running = toEvalSlice(
    recorded,
    { ...run, id: 'new', status: 'running', finishedAt: undefined },
    'test',
  );

  expect(summarizeEvalSlices(running, complete, null)).toMatchObject({
    latest: { state: 'running' },
    latestTerminal: { state: 'complete' },
    failing: true,
  });
  expect(summarizeEvalSlices(running, null, null).failing).toBeNull();
});
