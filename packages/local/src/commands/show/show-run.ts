import * as Effect from 'effect/Effect';
import type { CaseResult } from '@attest/contracts';
import {
  caseReason,
  MAX_PAGE_LIMIT,
  summarizeCaseRecord,
  type CaseRecord,
  type CaseSummary,
  type RunStore,
} from '@attest/core';

import type { LoadedProject } from '../../project/project-loader/index.js';
import { toSafeRunSummary } from '../list/list-command.js';
import { withReadonlyRunStore } from '../run-store/readonly-run-store.js';
import { missingRun, resolveRunId } from '../run-store/resolve-run-id.js';
import { withRunNotFound } from '../run-store/run-not-found.js';
import type { CaseFilter, RunShowResource } from '../shared/command-result.js';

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
    metrics: record.metrics.map((metric) =>
      metric.status === 'evaluated'
        ? { name: metric.metricName, status: metric.status, score: metric.score, pass: metric.pass }
        : { name: metric.metricName, status: metric.status },
    ),
  };

  return verdict === 'pass' ? result : { ...result, reason: caseReason(record) };
};

/** Lists the matching cases in completion order, reading the evidence of only those it returns. */
const listRunCases = Effect.fn('listRunCases')(function* (
  store: RunStore,
  runId: string,
  filter: CaseFilter,
) {
  const matching: CaseSummary[] = [];
  let cursor: string | undefined;

  do {
    const page = yield* store.listCaseSummaries(runId, { cursor, limit: MAX_PAGE_LIMIT });
    matching.push(...page.items.filter(({ verdict }) => filter === 'all' || verdict !== 'pass'));
    cursor = page.nextCursor;
  } while (cursor !== undefined);

  const cases = yield* Effect.forEach(
    matching.slice(0, SHOWN_CASE_LIMIT),
    ({ suiteName, caseId }) =>
      store.getCase(runId, suiteName, caseId).pipe(Effect.map(toCaseResult)),
  );

  return { case_filter: filter, cases, omitted_cases: matching.length - cases.length };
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
          const summary = toSafeRunSummary(yield* store.getRun(id));

          const resource: RunShowResource = {
            ...summary,
            ...(yield* listRunCases(store, id, options.cases)),
          };

          // Ordinary runs need no story index. It never includes raw prompts or outputs.
          if (summary.labels?.stories !== 'true') return resource;
          const { cases } = yield* store.getRunWithCases(id);

          const stories = cases.flatMap(({ suiteName, caseId, diagnostics }) =>
            diagnostics.storyTurns === undefined
              ? []
              : [{ test_id: suiteName, case_id: caseId, story_turns: diagnostics.storyTurns }],
          );

          return { ...resource, stories };
        }),
      ),
    () => missingRun(options.id),
  );

  if (run === undefined) return yield* missingRun(options.id);

  return run;
});

export { showRun };
