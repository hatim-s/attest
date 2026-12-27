import type { EvalCaseWindow, EvalSlice } from '@tasdiq/core/records';
import { didNotPass } from '../../components/marks/verdict-words.js';

/** A case's result in one run; `null` means the case has no row in that run. */
type WindowCell = EvalCaseWindow['items'][number]['cells'][number];

type CaseCell = NonNullable<WindowCell>;

/** The Test cases tab's chips, in the order they show. */
const CASE_FILTERS = ['all', 'failing', 'flaky'] as const;

type CaseFilter = (typeof CASE_FILTERS)[number];

/**
 * Whether a verdict changed and changed back on the next result, in either direction. A change
 * that lasted, such as a regression or its fix, is not flaky. Skipped and missing results carry no
 * verdict, so they neither make nor break a change.
 */
const isFlaky = (cells: readonly WindowCell[]): boolean => {
  const passes = cells.flatMap((cell) =>
    cell === 'pass' ? [true] : didNotPass(cell) ? [false] : [],
  );

  return passes.some(
    (passed, index) =>
      index > 0 &&
      index < passes.length - 1 &&
      passes[index - 1] !== passed &&
      passes[index + 1] !== passed,
  );
};

/** How a case stands across the window's runs. */
type CaseStanding = { failing: boolean; flaky: boolean; passed: number; recorded: number };

/**
 * The run whose cells decide Failing: the newest slice with a result for every planned case. A
 * running or partial slice never decides whether a case is failing. Runs are newest first.
 */
const verdictRunIndex = (runs: readonly Pick<EvalSlice, 'state'>[]): number =>
  runs.findIndex((run) => run.state === 'complete');

/** Passed results over recorded ones. A skipped result is recorded; a missing row is not. */
const passedCount = (cells: readonly WindowCell[]) => ({
  passed: cells.filter((cell) => cell === 'pass').length,
  recorded: cells.filter((cell) => cell !== null).length,
});

/**
 * Failing: the case failed or errored in the newest complete run. Flaky: its verdict went back and
 * forth without a lasting change. `cells[i]` lines up with `runs[i]`.
 */
const caseStanding = (
  runs: readonly Pick<EvalSlice, 'state'>[],
  cells: readonly WindowCell[],
): CaseStanding => {
  const verdictIndex = verdictRunIndex(runs);

  return {
    failing: verdictIndex !== -1 && didNotPass(cells[verdictIndex] ?? null),
    flaky: isFlaky(cells),
    ...passedCount(cells),
  };
};

/** Whether a case belongs under a chip. */
const matchesFilter = (standing: CaseStanding, filter: CaseFilter): boolean =>
  filter === 'all' || standing[filter];

export {
  CASE_FILTERS,
  caseStanding,
  matchesFilter,
  passedCount,
  verdictRunIndex,
  type CaseCell,
  type CaseFilter,
  type CaseStanding,
  type WindowCell,
};
