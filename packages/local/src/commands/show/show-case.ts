import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  parseWithSchemaSync,
  redactTyped,
  redactTypedCaseId,
  type CaseDetail,
  type CaseTurn,
} from '@tasdiq/contracts';
import {
  caseReason,
  createMetricNamer,
  failedCheckReasons,
  metricStderr,
  StoreError,
  summarizeCaseRecord,
  type CaseRecord,
  type MetricName,
  type RunStore,
  type StoredMetricEvaluation,
  type StoredStoryTurn,
} from '@tasdiq/core';

import { LocalError } from '../../errors/index.js';
import { withReadonlyRunStore } from '../run-store/readonly-run-store.js';
import { missingRun, resolveRun } from '../run-store/resolve-run.js';
import { shellWord } from '../shared/shell-word.js';
import { summarizeTrace } from './summarize-trace.js';

type CaseQuery = { id: string; runId?: string; testId?: string };

const missingCase = ({ id, testId }: CaseQuery, runId: string | undefined): LocalError => {
  const shown = redactTypedCaseId(id);

  return new LocalError(
    'resource_not_found',
    `Case ${testId === undefined ? shown : `${redactTyped(testId)}/${shown}`} was not found in ${runId === undefined ? 'any run' : `run ${runId}`}.`,
    {
      path: '<id>',
      details: { case_id: shown },
      hint: `Run \`tasdiq show run ${shellWord(runId ?? 'latest')} --cases all\` to list the cases of a run.`,
    },
  );
};

/** Names every test of the project's eval runs. */
const listTestIds = Effect.fn('listTestIds')(function* (store: RunStore) {
  const testIds: string[] = [];
  let cursor: string | undefined;

  do {
    const page = yield* store.listEvals({ cursor });
    testIds.push(...page.items.map(({ suiteName }) => suiteName));
    cursor = page.nextCursor;
  } while (cursor !== undefined);

  return testIds;
});

/** Finds the newest eval run that recorded the case, and every test it belongs to there. */
const findNewestRunWithCase = Effect.fn('findNewestRunWithCase')(function* (
  store: RunStore,
  query: CaseQuery,
) {
  const testIds = query.testId === undefined ? yield* listTestIds(store) : [query.testId];

  const newest = yield* Effect.forEach(testIds, (testId) =>
    store
      .getCaseHistory(testId, query.id, { limit: 1 })
      .pipe(Effect.map(({ items }) => items.map((item) => ({ ...item, testId })))),
  );

  const found = newest
    .flat()
    .sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.runId.localeCompare(left.runId),
    );

  const [first] = found;

  if (first === undefined) return yield* missingCase(query, undefined);

  return {
    runId: first.runId,
    testIds: found.filter(({ runId }) => runId === first.runId).map(({ testId }) => testId),
  };
});

/** Finds the tests that hold the case in one named run. */
const findInRun = Effect.fn('findInRun')(function* (
  store: RunStore,
  query: CaseQuery & { runId: string },
) {
  const { id: runId } = yield* resolveRun(store, query.runId, '--run');

  if (query.testId !== undefined) return { runId, testIds: [query.testId] };
  const cases = yield* store.listDiffCases(runId);

  return {
    runId,
    testIds: cases.filter(({ caseId }) => caseId === query.id).map(({ suiteName }) => suiteName),
  };
});

/** Settles on one stored case, or fails with the test ids to choose from. */
const locateCase = Effect.fn('locateCase')(function* (store: RunStore, query: CaseQuery) {
  const { runId, testIds } =
    query.runId === undefined
      ? yield* findNewestRunWithCase(store, query)
      : yield* findInRun(store, { ...query, runId: query.runId });

  const [testId] = testIds;

  if (testId === undefined) return yield* missingCase(query, runId);

  if (testIds.length > 1) {
    const choices = testIds.toSorted();

    return yield* new LocalError(
      'cli_missing_input',
      `Case ${query.id} belongs to ${choices.length} tests in run ${runId}: ${choices.join(', ')}.`,
      {
        path: '--test',
        hint: `Pass one of them, such as \`--test ${choices[0]}\`.`,
        details: { case_id: query.id, run_id: runId, test_ids: choices },
      },
    );
  }

  return yield* store
    .getCase(runId, testId, query.id)
    .pipe(
      Effect.mapError((error) =>
        error instanceof StoreError && error.code === 'CASE_NOT_FOUND'
          ? missingCase(query, runId)
          : error,
      ),
    );
});

const toMetricDetail = (
  metric: StoredMetricEvaluation,
  name: MetricName,
): CaseDetail['metrics'][number] => {
  const identity = {
    ...name,
    kind: metric.kind,
    rationale: metric.rationale,
  };

  return metric.status === 'evaluated'
    ? {
        ...identity,
        status: metric.status,
        corrections: metric.corrections,
        score: metric.score,
        pass: metric.pass,
        failed_checks: failedCheckReasons(metric),
      }
    : {
        ...identity,
        status: metric.status,
        error: { ...metric.error, stderr_excerpt: metricStderr(metric) },
      };
};

/** Projects one durable story turn onto the case detail contract. */
const toTurn = (turn: StoredStoryTurn): CaseTurn => {
  const shared = {
    turn_id: turn.turn_id,
    turn_index: turn.turn_index,
    verdict: turn.verdict,
    duration_ms: turn.duration_ms,
    input: turn.input,
    expected: turn.expected,
    metrics: turn.metrics.map((metric) => toMetricDetail(metric, { metric_id: metric.metricName })),
  };

  const generated = turn.generated;

  const generatedBy =
    generated === undefined
      ? undefined
      : { writer: generated.writer, instructions: generated.instructions };

  switch (turn.ended_by) {
    case 'output':
      return { ...shared, ended_by: turn.ended_by, output: turn.output, generated_by: generatedBy };
    case 'agent_error':
      return { ...shared, ended_by: turn.ended_by, error: turn.error, generated_by: generatedBy };
    case 'hook_error':
      return {
        ...shared,
        ended_by: turn.ended_by,
        error: turn.error,
        output: turn.output,
        generated_by: generatedBy,
      };
    case 'writer_error':
      return {
        ...shared,
        ended_by: turn.ended_by,
        error: turn.error,
        generated_by: { writer: turn.generated.writer, instructions: turn.generated.instructions },
      };
  }
};

/** Reads the agent's output or its error, whichever the case ended in. */
const toOutcome = (record: CaseRecord): Pick<CaseDetail, 'error' | 'output' | 'trace'> => {
  if (record.outcome !== 'completed')
    return { error: { code: record.errorCode, message: record.errorMessage } };

  const trace = record.trace === undefined ? undefined : summarizeTrace(record.trace);

  if (record.response.error !== undefined) return { error: record.response.error, trace };

  // The store types only the envelope fields a verdict reads, so the output is parsed here.
  return {
    output: parseWithSchemaSync(Schema.UndefinedOr(Schema.Json), record.response.output),
    trace,
  };
};

/** Runs from before Tasdiq stored case definitions cannot show what was expected. */
const MISSING_DEFINITION_WARNING = {
  code: 'case_definition_missing',
  message: 'Case definition was not recorded.',
};

/** Reads everything one stored case holds, except its raw attempts and trace spans. */
const showCase = Effect.fn('showCase')(function* (root: string, query: CaseQuery) {
  const detail = yield* withReadonlyRunStore(root, (store) =>
    Effect.gen(function* () {
      const record = yield* locateCase(store, query);

      const { storyTurns, caseDefinition } = record.diagnostics;

      const { verdict } = summarizeCaseRecord(record);
      const nameMetric = createMetricNamer(storyTurns);

      return {
        run_id: record.runId,
        test_id: record.suiteName,
        case_id: record.caseId,
        verdict,
        reason: verdict === 'pass' ? undefined : caseReason(record),
        outcome: record.outcome,
        started_at: record.startedAt,
        duration_ms: record.durationMs,
        attempt_count: record.attempts.length,
        input: record.request?.input,
        expected: caseDefinition?.expected,
        tags: caseDefinition?.tags,
        folder: caseDefinition?.folder,
        turns: storyTurns?.map(toTurn),
        warnings: [
          ...record.warnings,
          ...(caseDefinition === undefined ? [MISSING_DEFINITION_WARNING] : []),
        ],
        ...toOutcome(record),
        lifecycle_error: record.diagnostics.lifecycleError,
        stderr_excerpt: record.diagnostics.stderrExcerpt,
        metrics: record.metrics.map((metric) =>
          toMetricDetail(metric, nameMetric(metric.metricName)),
        ),
      } satisfies CaseDetail;
    }),
  );

  if (detail === undefined)
    return yield* query.runId === undefined
      ? missingCase(query, undefined)
      : missingRun(query.runId, '--run');

  return detail;
});

export { showCase, type CaseQuery };
