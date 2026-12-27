import { describe, expect, it } from 'vitest';
import { caseStanding, passedCount, type WindowCell } from '../case-standing.js';

const complete = { state: 'complete' } as const;

const running = { state: 'running' } as const;

const incomplete = { state: 'incomplete' } as const;

describe('Failing', () => {
  it('reads the newest complete run', () => {
    expect(caseStanding([complete, complete], ['fail', 'pass']).failing).toBe(true);
    expect(caseStanding([complete, complete], ['error', 'pass']).failing).toBe(true);
    expect(caseStanding([complete, complete], ['pass', 'fail']).failing).toBe(false);
  });

  it('skips newer runs that did not complete', () => {
    expect(caseStanding([running, incomplete, complete], ['pass', 'pass', 'fail']).failing).toBe(
      true,
    );
    expect(caseStanding([incomplete, complete], ['fail', 'pass']).failing).toBe(false);
  });

  it('is never failing without a complete run', () => {
    expect(caseStanding([running, incomplete], ['fail', 'error']).failing).toBe(false);
    expect(caseStanding([], []).failing).toBe(false);
  });

  it('does not treat a missing row or a skipped result as a failure', () => {
    expect(caseStanding([complete, complete], [null, 'fail']).failing).toBe(false);
    expect(caseStanding([complete, complete], ['skipped', 'fail']).failing).toBe(false);
  });
});

describe('Flaky', () => {
  const flaky = (...cells: WindowCell[]) =>
    caseStanding(
      cells.map(() => complete),
      cells,
    ).flaky;

  it('needs a verdict that changed and changed back on the next result', () => {
    expect(flaky('pass', 'fail', 'pass')).toBe(true);
    expect(flaky('fail', 'pass', 'error')).toBe(true);
    expect(flaky('pass', 'pass', 'error', 'pass', 'pass')).toBe(true);
  });

  it('leaves out a regression, a fix, and a regression that was fixed', () => {
    expect(flaky('fail', 'fail', 'pass', 'pass')).toBe(false);
    expect(flaky('fail', 'pass')).toBe(false);
    expect(flaky('pass', 'fail')).toBe(false);
    expect(flaky('pass', 'pass', 'fail', 'fail', 'pass', 'pass')).toBe(false);
  });

  it('reads through missing rows and skipped results, and a failure and an error are one verdict', () => {
    expect(flaky('pass', null, 'fail', 'skipped', 'pass')).toBe(true);
    expect(flaky('pass', null, 'skipped', 'pass')).toBe(false);
    expect(flaky('fail', 'error', 'fail')).toBe(false);
  });
});

describe('passed count', () => {
  it('counts recorded results only, skipped included', () => {
    expect(passedCount(['pass', null, 'skipped', 'fail', 'pass', null])).toEqual({
      passed: 2,
      recorded: 4,
    });
  });

  it('is zero of zero when the case has no row in any run', () => {
    expect(passedCount([null, null])).toEqual({ passed: 0, recorded: 0 });
  });
});
