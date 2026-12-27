import { runFailureReasonSchema } from '@tasdiq/contracts';
import { isString, parseWithSchema, parseWithSchemaSync, stripStruct } from '@tasdiq/contracts';
import * as Schema from 'effect/Schema';
import type { JsonValue } from '@tasdiq/contracts';
import {
  StoreError,
  runRecordSchema,
  caseRecordSchema,
  rememberAlphaStoryReceipts,
  diffCaseSchema,
  projectDiffMetrics,
  recordedCaseDiagnosticsSchema,
  storedMetricEvaluationSchema,
  type CaseRecord,
  type DiffCase,
  type RunRecord,
  type StoredMetricEvaluation,
} from '@tasdiq/core';

import type { Kysely } from 'kysely';
import type { RunTotals } from './dashboard-totals.js';
import type { CasesTable, Database, MetricResultsTable, RunsTable } from '../schema.js';

/** Selects a full run row for hydration or finalization. */
const selectRunRow = (database: Kysely<Database>, runId: string) =>
  database.selectFrom('runs').selectAll().where('id', '=', runId);

/** Looks up the full case by its immutable run, suite and case identity. */
const selectCaseRow = (
  database: Kysely<Database>,
  identity: { runId: string; suiteName: string; caseId: string },
) =>
  database
    .selectFrom('cases')
    .selectAll()
    .where('run_id', '=', identity.runId)
    .where('suite_name', '=', identity.suiteName)
    .where('case_id', '=', identity.caseId)
    .executeTakeFirst();

// BOUNDARY: Rehydrated SQL JSON is checked against its complete owner record schema.
const parseStored = <T>(schema: Schema.ConstraintDecoder<T>, value: unknown): T => {
  const parsed = parseWithSchema(schema, value);

  if (!parsed.ok)
    throw new StoreError('CORRUPT_DATA', 'Stored record violates its schema.', {
      cause: parsed.error,
    });

  return parsed.value;
};

const parseJson = (serialized: string | null): JsonValue | undefined => {
  if (serialized === null) {
    return undefined;
  }

  try {
    return parseWithSchemaSync(Schema.Json, JSON.parse(serialized));
  } catch (error) {
    throw new StoreError('CORRUPT_DATA', 'Stored JSON could not be rehydrated.', { cause: error });
  }
};

const parseRequiredJson = (serialized: string, field: string): JsonValue => {
  const value = parseJson(serialized);

  if (value === undefined) {
    throw new StoreError('CORRUPT_DATA', `Stored ${field} JSON is missing.`);
  }

  return value;
};

const storedFailureSchema = stripStruct({
  reason: Schema.optional(Schema.Union([runFailureReasonSchema, Schema.String])),
});

/** Restores a public run record from its row and the totals its caller computed. */
const toRunRecord = (row: RunsTable, totals: RunTotals | undefined): RunRecord => {
  const { reason } =
    row.status !== 'running' && row.summary_json !== null
      ? parseStored(storedFailureSchema, parseJson(row.summary_json))
      : {};

  return parseStored(runRecordSchema, {
    id: row.id,
    createdAt: row.created_at,
    finishedAt: row.finished_at ?? undefined,
    status: row.status,
    schemaId: row.schema_id,
    configHash: row.config_hash,
    configJson: row.config_json,
    gitSha: row.git_sha ?? undefined,
    gitBranch: row.git_branch ?? undefined,
    labels: parseJson(row.labels_json),
    ...totals,
    reason: isString(reason)
      ? reason === 'interrupted'
        ? { code: 'interrupted' }
        : { code: 'hook_failed', message: reason }
      : reason,
  });
};

/** Restores a metric evaluation while enforcing its persisted status discriminant. */
type MetricResultRow = Omit<MetricResultsTable, 'status'> & { status: string };

const toMetricEvaluation = (row: MetricResultRow): StoredMetricEvaluation => {
  const shared = {
    metricName: row.metric_name,
    kind: row.kind,
    rationale: row.rationale ?? undefined,
    details: parseJson(row.details_json),
    judgeIo: parseJson(row.judge_io_json),
    durationMs: row.duration_ms ?? undefined,
  };

  if (row.status === 'evaluated') {
    if (row.score === null || (row.pass !== 0 && row.pass !== 1) || row.error_json !== null) {
      throw new StoreError('CORRUPT_DATA', 'Stored evaluated metric violates its discriminant.');
    }

    return parseStored(storedMetricEvaluationSchema, {
      ...shared,
      status: 'evaluated',
      score: row.score,
      pass: row.pass === 1,
    });
  }

  if (
    row.status !== 'error' ||
    row.error_json === null ||
    row.score !== null ||
    row.pass !== null
  ) {
    throw new StoreError('CORRUPT_DATA', 'Stored errored metric violates its discriminant.');
  }

  return parseStored(storedMetricEvaluationSchema, {
    ...shared,
    status: 'error',
    error: parseRequiredJson(row.error_json, 'metric error'),
  });
};

type DiffMetricColumns = Pick<MetricResultsTable, 'metric_name' | 'status' | 'score' | 'pass'>;

/** One case column set repeated per metric; the metric columns are null for a case without any. */
type DiffRow = Pick<CasesTable, 'id' | 'suite_name' | 'case_id' | 'input_hash' | 'verdict'> & {
  [Column in keyof DiffMetricColumns]: DiffMetricColumns[Column] | null;
};

/**
 * Reads one joined metric row, rejecting columns that contradict its status. The metric name is
 * validated with the rest of the case by the caller.
 */
const toDiffMetric = ({ metric_name, status, score, pass }: DiffRow) => {
  if (status === 'evaluated' && score !== null && (pass === 0 || pass === 1))
    return { metricName: metric_name, status, score, pass: pass === 1 };

  if (status === 'error' && score === null && pass === null)
    return { metricName: metric_name, status };

  throw new StoreError('CORRUPT_DATA', 'Stored metric violates its discriminant.');
};

/** Folds joined rows, already adjacent per case, into validated comparison projections. */
const toDiffCases = (
  rows: readonly DiffRow[],
  storyRows: readonly Pick<CasesTable, 'id' | 'diagnostics_json'>[],
): DiffCase[] => {
  const cases = new Map<string, { row: DiffRow; metrics: ReturnType<typeof toDiffMetric>[] }>();
  const diagnostics = new Map(storyRows.map(({ id, diagnostics_json }) => [id, diagnostics_json]));

  for (const row of rows) {
    const entry = cases.get(row.id) ?? { row, metrics: [] };

    if (row.metric_name !== null) entry.metrics.push(toDiffMetric(row));
    cases.set(row.id, entry);
  }

  return Array.from(cases.values(), ({ row, metrics }) => {
    const diffCase = parseStored(diffCaseSchema, {
      suiteName: row.suite_name,
      caseId: row.case_id,
      inputHash: row.input_hash,
      verdict: row.verdict,
      metrics,
    });

    const json = diagnostics.get(row.id);

    if (json === undefined) return diffCase;

    const { storyTurns } = parseStored(
      recordedCaseDiagnosticsSchema,
      parseRequiredJson(json, 'diagnostics'),
    );

    return { ...diffCase, metrics: projectDiffMetrics(diffCase.metrics, storyTurns) };
  });
};

/** Restores a discriminated public case and its metric evidence from initial schema rows. */
const toCaseRecord = (
  row: CasesTable,
  metrics: readonly StoredMetricEvaluation[],
  useStoredVerdict = true,
): CaseRecord => {
  const shared = {
    verdict: useStoredVerdict ? row.verdict : undefined,
    rowId: row.id,
    runId: row.run_id,
    inputHash: row.input_hash,
    caseId: row.case_id,
    suiteName: row.suite_name,
    startedAt: row.started_at,
    durationMs: row.duration_ms,
    request: parseRequiredJson(row.request_json, 'request'),
    warnings: parseRequiredJson(row.warnings_json, 'warnings'),
    diagnostics: parseRequiredJson(row.diagnostics_json, 'diagnostics'),
    attempts: parseRequiredJson(row.attempts_json, 'attempts'),
    expectedMetrics: parseRequiredJson(row.expected_metrics_json, 'expected metrics'),
    metrics,
  };

  type CaseOutcomeFields =
    | { outcome: 'completed'; response: JsonValue; trace: JsonValue | undefined }
    | { outcome: string; errorCode: string; errorMessage: string };

  const decode = (fields: CaseOutcomeFields) => {
    const record = parseStored(caseRecordSchema, { ...shared, ...fields });
    rememberAlphaStoryReceipts(record, shared.diagnostics);

    return record;
  };

  if (row.outcome === 'completed') {
    if (row.response_json === null || row.error_code !== null) {
      throw new StoreError('CORRUPT_DATA', 'Stored completed case violates its discriminant.');
    }

    return decode({
      outcome: 'completed',
      response: parseRequiredJson(row.response_json, 'response'),
      trace: parseJson(row.trace_json),
    });
  }

  if (row.error_code === null || row.error_message === null || row.trace_json !== null) {
    throw new StoreError('CORRUPT_DATA', 'Stored failed case violates its discriminant.');
  }

  return decode({
    outcome: row.outcome,
    errorCode: row.error_code,
    errorMessage: row.error_message,
  });
};

export { selectRunRow, selectCaseRow, toCaseRecord, toDiffCases, toMetricEvaluation, toRunRecord };
