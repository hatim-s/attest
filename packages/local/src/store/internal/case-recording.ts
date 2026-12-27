import { EVAL_RUN_SCHEMA_ID } from '@attest/contracts';
import { canonicalTime } from '@attest/core/records';
import type { Transaction } from 'kysely';

import {
  canonicalStringify,
  summarizeCaseRecord,
  contentHash,
  StoreError,
  parseRecord,
  storedCaseExecutionSchema,
  storedMetricEvaluationSchema,
  type CaseRecord,
  type StoredCaseExecution,
  type StoredMetricEvaluation,
} from '@attest/core';

import { incrementSuiteTotals } from './dashboard-totals.js';
import type { Database } from '../schema.js';
import { selectCaseRow, toCaseRecord, toMetricEvaluation } from './row-mapping.js';
import { createUlid } from './create-ulid.js';
import { toSpanAttribute } from './span-attribute.js';

/** Aggregates execution and evaluation violations before a database transaction begins. */
// BOUNDARY: Public store submissions are parsed with the execution and metric owner schemas before any transaction.
const validateCaseRecordInput = (execution: unknown, evaluations: unknown) => {
  const parsedExecution = parseRecord(storedCaseExecutionSchema, execution, 'execution');
  const violations = parsedExecution.ok ? [] : [...parsedExecution.violations];
  const parsedEvaluations: StoredMetricEvaluation[] = [];

  if (!Array.isArray(evaluations)) violations.push('evaluations must be an array');
  else
    evaluations.forEach((evaluation, index) => {
      const parsed = parseRecord(storedMetricEvaluationSchema, evaluation, `evaluations[${index}]`);

      if (parsed.ok) parsedEvaluations.push(parsed.value);
      else violations.push(...parsed.violations);
    });

  if (!parsedExecution.ok || violations.length > 0) {
    throw new StoreError('INVALID_RECORD', `Invalid case record: ${violations.join('; ')}.`);
  }

  return { execution: parsedExecution.value, evaluations: parsedEvaluations };
};

const metricOutcomeColumns = (evaluation: StoredMetricEvaluation) => {
  if (evaluation.status === 'evaluated') {
    return { score: evaluation.score, pass: Number(evaluation.pass), error_json: null };
  }

  return { score: null, pass: null, error_json: canonicalStringify(evaluation.error) };
};

/** Story identity includes each input delivered to the tested agent, in order. */
const effectiveInputHash = (execution: StoredCaseExecution): string => {
  const { storyTurns } = execution.diagnostics;

  return contentHash(
    storyTurns === undefined
      ? execution.request.input
      : storyTurns.flatMap((turn) => (turn.input === undefined ? [] : [turn.input])),
  );
};

const executionHash = (
  execution: StoredCaseExecution,
  evaluations: readonly StoredMetricEvaluation[],
): string => contentHash({ execution, evaluations });

const toExecution = (record: CaseRecord): StoredCaseExecution => {
  const shared = {
    caseId: record.caseId,
    suiteName: record.suiteName,
    request: record.request,
    startedAt: record.startedAt,
    durationMs: record.durationMs,
    warnings: record.warnings,
    diagnostics: record.diagnostics,
    attempts: record.attempts,
    expectedMetrics: record.expectedMetrics,
  };

  return record.outcome === 'completed'
    ? { ...shared, outcome: 'completed', response: record.response, trace: record.trace }
    : {
        ...shared,
        outcome: record.outcome,
        errorCode: record.errorCode,
        errorMessage: record.errorMessage,
      };
};

/** Hydrates a previously recorded case so retries compare all persisted evidence. */
const readExistingCase = async (
  database: Transaction<Database>,
  runId: string,
  execution: StoredCaseExecution,
): Promise<CaseRecord | undefined> => {
  const row = await selectCaseRow(database, {
    runId,
    suiteName: execution.suiteName,
    caseId: execution.caseId,
  });

  if (!row) return undefined;

  const metrics = await database
    .selectFrom('metric_results')
    .selectAll()
    .where('case_row_id', '=', row.id)
    .orderBy('id')
    .execute();

  return toCaseRecord(row, metrics.map(toMetricEvaluation));
};

/** Persists one validated case transaction with post-commit-crash idempotent replay handling. */
const recordCaseTransaction = async (
  database: Transaction<Database>,
  runId: string,
  execution: StoredCaseExecution,
  evaluations: readonly StoredMetricEvaluation[],
): Promise<void> => {
  const run = await database
    .selectFrom('runs')
    .select(['status', 'created_at', 'schema_id'])
    .where('id', '=', runId)
    .executeTakeFirst();

  if (!run) throw new StoreError('RUN_NOT_FOUND', `Run ${runId} was not found.`);

  const existing = await readExistingCase(database, runId, execution);

  if (existing) {
    const sameInput = existing.inputHash === effectiveInputHash(execution);

    const sameExecution =
      executionHash(toExecution(existing), existing.metrics) ===
      executionHash(execution, evaluations);

    if (sameInput && sameExecution) return;
    throw new StoreError(
      'CASE_CONFLICT',
      `Case ${execution.suiteName}/${execution.caseId} conflicts with its stored record.`,
    );
  }

  if (run.status !== 'running')
    throw new StoreError('RUN_FINALIZED', `Run ${runId} is already finalized.`);

  const caseRowId = createUlid();
  const completed = execution.outcome === 'completed';
  const inputHash = effectiveInputHash(execution);

  const summary = summarizeCaseRecord({
    ...execution,
    rowId: caseRowId,
    runId,
    inputHash,
    metrics: evaluations,
  });

  await database
    .insertInto('cases')
    .values({
      id: caseRowId,
      is_eval: Number(run.schema_id === EVAL_RUN_SCHEMA_ID),
      run_created_at: canonicalTime(run.created_at, 'CORRUPT_DATA'),
      verdict: summary.verdict,
      run_id: runId,
      case_id: execution.caseId,
      suite_name: execution.suiteName,
      outcome: execution.outcome,
      started_at: execution.startedAt,
      duration_ms: execution.durationMs,
      input_hash: inputHash,
      request_json: canonicalStringify(execution.request),
      response_json: completed ? canonicalStringify(execution.response) : null,
      error_code: completed ? null : execution.errorCode,
      error_message: completed ? null : execution.errorMessage,
      warnings_json: canonicalStringify(execution.warnings),
      diagnostics_json: canonicalStringify(execution.diagnostics),
      attempts_json: canonicalStringify(execution.attempts),
      expected_metrics_json: canonicalStringify(execution.expectedMetrics),
      trace_json: completed && execution.trace ? canonicalStringify(execution.trace) : null,
    })
    .execute();

  if (evaluations.length > 0) {
    await database
      .insertInto('metric_results')
      .values(
        evaluations.map((evaluation) => ({
          id: createUlid(),
          case_row_id: caseRowId,
          metric_name: evaluation.metricName,
          kind: evaluation.kind,
          status: evaluation.status,
          ...metricOutcomeColumns(evaluation),
          rationale: evaluation.rationale ?? null,
          details_json:
            evaluation.details === undefined ? null : canonicalStringify(evaluation.details),
          judge_io_json:
            evaluation.judgeIo === undefined ? null : canonicalStringify(evaluation.judgeIo),
          duration_ms: evaluation.durationMs ?? null,
        })),
      )
      .execute();
  }

  await incrementSuiteTotals(database, runId, run.created_at, summary);

  const spans = completed ? (execution.trace?.spans ?? []) : [];

  if (spans.length > 0) {
    await database
      .insertInto('spans')
      .values(
        spans.map((span) => ({
          id: createUlid(),
          case_row_id: caseRowId,
          span_id: span.span_id,
          parent_span_id: span.parent_span_id,
          kind: span.kind,
          name: span.name,
          start_time: span.start_time,
          end_time: span.end_time,
          status: span.status?.code ?? null,
          tool_name: toSpanAttribute(span.attributes?.['gen_ai.tool.name']),
          model_name: toSpanAttribute(span.attributes?.['gen_ai.request.model']),
        })),
      )
      .execute();
  }
};

export { recordCaseTransaction, validateCaseRecordInput };
