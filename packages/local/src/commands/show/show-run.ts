import * as Effect from 'effect/Effect';
import type { CaseResult } from '@attest/contracts';
import {
  caseReason,
  MAX_PAGE_LIMIT,
  summarizeCaseRecord,
  toMetricOutcomes,
  type CaseRecord,
  type CaseSummary,
  type RunRecord,
  type RunStore,
} from '@attest/core';

import type { LoadedProject } from '../../project/project-loader/index.js';
import { toSafeRunSummary } from '../list/list-command.js';
import { withReadonlyRunStore } from '../run-store/readonly-run-store.js';
import { missingRun, resolveRunId } from '../run-store/resolve-run-id.js';
import { withRunNotFound } from '../run-store/run-not-found.js';
import type { CaseFilter, RunShowResource } from '../shared/command-result.js';
import { recordedEvalRun } from './recorded-eval-run.js';

/** Bounds the output and the per-case reads. The dashboard and the report page through the rest. */
const SHOWN_CASE_LIMIT = 100;

/** Projects one stored case onto the row `show run` lists. */
const toCaseResult = (record: CaseRecord): CaseResult => {
  const { verdict } = summarizeCaseRecord(record);

  const result: CaseResult = {
    test_id: record.suiteName,
    case_id: record.caseId,
    verdict,
    duration_ms: record.durationMs,
    metrics: toMetricOutcomes(record.metrics),
  };

  return verdict === 'pass' ? result : { ...result, reason: caseReason(record) };
};

/** Lists the turns of the stories among the listed cases. It never includes prompts or outputs. */
const toStories = (records: readonly CaseRecord[]): NonNullable<RunShowResource['stories']> =>
  records.flatMap(({ suiteName, caseId, diagnostics }) => {
    const turns = diagnostics.storyTurns ?? diagnostics.alphaStoryReceipts;
    if (turns === undefined) return [];

    return [{
      test_id: suiteName,
      case_id: caseId,
      story_turns: turns.map(({ turn_id, turn_index, verdict, path }) => ({ turn_id, turn_index, verdict, path })),
    }];
  });

const caseKey = (testId: string, caseId: string): string => JSON.stringify([testId, caseId]);

/**
 * Puts cases in the order the run selected them, which is the order `eval run` lists them in. The
 * store returns completion order, and a run that is not an eval run keeps it.
 */
const inSelectedOrder = (run: RunRecord, cases: readonly CaseSummary[]): readonly CaseSummary[] => {
  const recorded = recordedEvalRun(run);

  if (recorded === undefined) return cases;

  const positions = new Map(
    recorded.snapshot.selected_cases.map(({ test_id, case_id }, index) => [
      caseKey(test_id, case_id),
      index,
    ]),
  );

  const positionOf = ({ suiteName, caseId }: CaseSummary): number =>
    positions.get(caseKey(suiteName, caseId)) ?? positions.size;

  return cases.toSorted((left, right) => positionOf(left) - positionOf(right));
};

/** Lists the matching cases in selected order, reading the evidence of only those it returns. */
const listRunCases = Effect.fn('listRunCases')(function* (
  store: RunStore,
  run: RunRecord,
  filter: CaseFilter,
) {
  const matching: CaseSummary[] = [];
  let cursor: string | undefined;

  do {
    const page = yield* store.listCaseSummaries(run.id, { cursor, limit: MAX_PAGE_LIMIT });
    matching.push(...page.items.filter(({ verdict }) => filter === 'all' || verdict !== 'pass'));
    cursor = page.nextCursor;
  } while (cursor !== undefined);

  const records = yield* Effect.forEach(
    inSelectedOrder(run, matching).slice(0, SHOWN_CASE_LIMIT),
    ({ suiteName, caseId }) => store.getCase(run.id, suiteName, caseId),
  );

  const listed = {
    case_filter: filter,
    cases: records.map(toCaseResult),
    omitted_cases: matching.length - records.length,
  };

  return run.labels?.stories === 'true' ? { ...listed, stories: toStories(records) } : listed;
});

/** Reads one run with a bounded list of its cases. */
const showRun = Effect.fn('showRun')(function* (
  project: LoadedProject,
  options: { id: string; cases: CaseFilter },
) {
  const run = yield* withRunNotFound(
    () =>
      withReadonlyRunStore(project.root, (store) =>
        Effect.gen(function* () {
          const id = yield* resolveRunId(store, options.id);
          const stored = yield* store.getRun(id);

          return {
            ...toSafeRunSummary(stored),
            ...(yield* listRunCases(store, stored, options.cases)),
          } satisfies RunShowResource;
        }),
      ),
    () => missingRun(options.id),
  );

  if (run === undefined) return yield* missingRun(options.id);

  return run;
});

export { showRun };
