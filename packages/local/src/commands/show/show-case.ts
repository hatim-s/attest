import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  parseWithSchemaSync,
  type CaseDetail,
  type CaseTurn,
  type TestCase,
} from '@attest/contracts';
import {
  caseReason,
  failedCheckReasons,
  metricStderr,
  StoreError,
  summarizeCaseRecord,
  type CaseRecord,
  type RunStore,
  type StoredMetricEvaluation,
  type StoredStoryTurn,
} from '@attest/core';

import { LocalError } from '../../errors/index.js';
import {
  redactCaseDefinition,
  redactProbeValue,
  sensitiveFieldValues,
} from '../agent/adapter/evidence-redaction.js';
import { resolveWriterSecrets } from '../eval/eval-turn-writer.js';
import { loadCommandProject } from '../project/load-command-project.js';
import { withReadonlyRunStore } from '../run-store/readonly-run-store.js';
import { missingRun, resolveRunId } from '../run-store/resolve-run-id.js';
import { withRunNotFound } from '../run-store/run-not-found.js';
import { expectedAtTurn, unchangedCase } from './unchanged-case.js';
import { summarizeTrace } from './summarize-trace.js';

type CaseQuery = { id: string; runId?: string; testId?: string };

const missingCase = ({ id, testId }: CaseQuery, runId: string | undefined): LocalError =>
  new LocalError(
    'resource_not_found',
    `Case ${testId === undefined ? id : `${testId}/${id}`} was not found in ${runId === undefined ? 'any run' : `run ${runId}`}.`,
    {
      path: id,
      hint: `Run \`attest show run ${runId ?? 'latest'} --cases all\` to list the cases of a run.`,
    },
  );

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
const findNewestRun = Effect.fn('findNewestRun')(function* (store: RunStore, query: CaseQuery) {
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
  const runId = yield* resolveRunId(store, query.runId);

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
      ? yield* findNewestRun(store, query)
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

const toMetricDetail = (metric: StoredMetricEvaluation): CaseDetail['metrics'][number] => {
  const identity = {
    name: metric.metricName,
    kind: metric.kind,
    rationale: metric.rationale,
  };

  return metric.status === 'evaluated'
    ? {
        ...identity,
        status: metric.status,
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

type LegacyCase = { definition: TestCase; secrets: readonly string[] };

/** Redacts the project's fallback expectation before presentation. */
const legacyExpected = ({ definition, secrets }: LegacyCase, index: number) => {
  const expected = expectedAtTurn(definition, index);

  return expected === undefined ? undefined : redactProbeValue(expected, secrets);
};

const toTurn = (turn: StoredStoryTurn, authored: LegacyCase | undefined): CaseTurn => ({
  turn_id: turn.turn_id,
  turn_index: turn.turn_index,
  verdict: turn.verdict,
  outcome: turn.outcome,
  duration_ms: turn.durationMs,
  generated_by:
    turn.generated === undefined
      ? undefined
      : { writer: turn.generated.writer, instructions: turn.generated.instructions },
  input: turn.input,
  expected: authored === undefined ? turn.expected : legacyExpected(authored, turn.turn_index),
  ...('error' in turn ? { error: turn.error } : { output: turn.output }),
  metrics: turn.metrics.map(toMetricDetail),
});

/** Pairs the stored evidence with the authored case, when that case is still the one that ran. */
const readAuthored = (
  record: CaseRecord,
  authored: LegacyCase | undefined,
): Pick<
  CaseDetail,
  'expected' | 'expected_state' | 'expected_source' | 'tags' | 'folder' | 'turns'
> => {
  const { storyTurns, caseDefinition } = record.diagnostics;
  const lastTurn = (storyTurns ?? record.diagnostics.alphaStoryReceipts)?.at(-1)?.turn_index ?? 0;

  const metadata =
    authored === undefined
      ? caseDefinition
      : redactCaseDefinition(authored.definition, authored.secrets);

  const expected =
    authored === undefined ? caseDefinition?.expected : legacyExpected(authored, lastTurn);

  const source =
    caseDefinition !== undefined ? 'record' : authored === undefined ? undefined : 'project';

  return {
    expected_state:
      source === undefined ? 'unconfirmed' : expected === undefined ? 'none' : 'confirmed',
    expected_source: source,
    tags: metadata?.tags,
    folder: metadata?.folder,
    expected,
    turns: storyTurns?.map((turn) => toTurn(turn, authored)),
  };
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

/** Reads the old authored case only when its content hash still matches. */
const loadLegacyCase = Effect.fn('loadLegacyCase')(function* (
  root: string,
  store: RunStore,
  record: CaseRecord,
) {
  const project = yield* loadCommandProject({
    project: root,
    workingDirectory: root,
    recover: false,
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));

  if (project === undefined) return;
  const definition = unchangedCase(project, yield* store.getRun(record.runId), record);

  if (definition === undefined) return;
  const test = project.tests.find(({ id }) => id === record.suiteName);
  const agent = project.agents.find(({ id }) => id === test?.agent_id);
  const writer = test?.turn_writer;

  const writerAgent =
    writer && 'agent_id' in writer
      ? project.agents.find(({ id }) => id === writer.agent_id)
      : undefined;

  const writerConfig = writer && 'model' in writer ? writer : writerAgent && { agent: writerAgent };

  const secrets = [
    ...(yield* resolveWriterSecrets(agent && { agent }, root)),
    ...(yield* resolveWriterSecrets(writerConfig, root)),
    ...sensitiveFieldValues(parseWithSchemaSync(Schema.Json, definition)),
  ];

  return { definition, secrets } satisfies LegacyCase;
});

/** Reads everything one stored case holds, except its raw attempts and trace spans. */
const showCase = Effect.fn('showCase')(function* (root: string, query: CaseQuery) {
  const detail = yield* withRunNotFound(
    () =>
      withReadonlyRunStore(root, (store) =>
        Effect.gen(function* () {
          const record = yield* locateCase(store, query);

          const authored =
            record.diagnostics.caseDefinition === undefined
              ? yield* loadLegacyCase(root, store, record)
              : undefined;

          const { verdict } = summarizeCaseRecord(record);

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
            input: record.request.input,
            ...readAuthored(record, authored),
            ...toOutcome(record),
            lifecycle_error: record.diagnostics.lifecycleError,
            stderr_excerpt: record.diagnostics.stderrExcerpt,
            metrics: record.metrics.map(toMetricDetail),
          } satisfies CaseDetail;
        }),
      ),
    () => missingRun(query.runId ?? query.id),
  );

  if (detail === undefined)
    return yield* query.runId === undefined
      ? missingCase(query, undefined)
      : missingRun(query.runId);

  return detail;
});

export { showCase, type CaseQuery };
