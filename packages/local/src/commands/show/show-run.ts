import * as Effect from 'effect/Effect';
import type { CaseResult, EvalRun } from '@attest/contracts';
import { evaluatePassGates } from '@attest/runtime';
import {
  caseReason,
  MAX_PAGE_LIMIT,
  readRecordedEvalRun,
  summarizeCaseRecord,
  toMetricOutcomes,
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
    metrics: toMetricOutcomes(record.metrics),
  };

  return verdict === 'pass' ? result : { ...result, reason: caseReason(record) };
};

/** Lists the matching cases in completion order, reading the evidence of only those it returns. */
const listRunCases = Effect.fn('listRunCases')(function* (
  store: RunStore,
  runId: string,
  filter: CaseFilter,
  config: EvalRun | undefined,
  completed: boolean,
) {
  const matching: CaseSummary[] = [];
  const gates = config?.effective_command.resolved.pass_gates;
  const verdicts: { test_id: string; verdict: CaseSummary['verdict'] }[] = [];
  let cursor: string | undefined;

  do {
    const page = yield* store.listCaseSummaries(runId, { cursor, limit: MAX_PAGE_LIMIT });

    if (gates !== undefined)
      verdicts.push(
        ...page.items.map(({ suiteName, verdict }) => ({ test_id: suiteName, verdict })),
      );

    matching.push(...page.items.filter(({ verdict }) => filter === 'all' || verdict !== 'pass'));
    cursor = page.nextCursor;
  } while (cursor !== undefined);

  const cases = yield* Effect.forEach(
    matching.slice(0, SHOWN_CASE_LIMIT),
    ({ suiteName, caseId }) =>
      store.getCase(runId, suiteName, caseId).pipe(Effect.map(toCaseResult)),
  );

  const result = { case_filter: filter, cases, omitted_cases: matching.length - cases.length };

  return gates === undefined
    ? result
    : {
        ...result,
        pass_gates: evaluatePassGates({
          cases: verdicts,
          gates,
          selected: config?.snapshot.selected_cases ?? [],
          completed,
        }).passGates,
      };
});

/** Reads authored gate settings from runs that carry the eval config. */
const storedEvalConfig = (config: string): EvalRun | undefined => {
  try {
    return readRecordedEvalRun(config);
  } catch {
    return undefined;
  }
};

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
          const record = yield* store.getRun(id);
          const summary = toSafeRunSummary(record);

          const resource: RunShowResource = {
            ...summary,
            ...(yield* listRunCases(
              store,
              id,
              options.cases,
              storedEvalConfig(record.configJson),
              record.status === 'completed',
            )),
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
