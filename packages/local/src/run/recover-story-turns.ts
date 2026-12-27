import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Struct from 'effect/Struct';
import * as Schema from 'effect/Schema';

import { isJsonObject, parseWithSchema } from '@tasdiq/contracts';
import {
  storedCaseExecutionSchema,
  storedStoryTurnSchema,
  type RunRecord,
  type RunStore,
  type StoredStoryTurn,
} from '@tasdiq/core';

import { LocalError } from '../errors/index.js';
import { errnoCode } from '../internal/errno-code.js';
import { prepareProjectFile } from '../project/project-path.js';
import { STATE_DIRECTORY } from '../project/state-directory.js';
import { historicalPlan } from '../store/internal/dashboard-boundary.js';

/** Reads one redacted receipt. A crash can leave the final file incomplete. */
const readReceipt = Effect.fn('readStoryReceipt')(function* (
  root: string,
  path: string,
  index: number,
) {
  const message = 'Could not read interrupted story evidence.';
  const file = yield* prepareProjectFile(root, path, { errorCode: 'project_read_failed', message });

  const source = yield* Effect.tryPromise({
    try: () => readFile(file, 'utf8'),
    catch: (cause) => new LocalError('project_read_failed', message, { file: path, cause }),
  }).pipe(
    Effect.catchIf(
      (error) => errnoCode(error.cause) === 'ENOENT',
      () => Effect.succeed(undefined),
    ),
  );

  if (source === undefined) return;

  let value: unknown;

  try {
    value = JSON.parse(source);
  } catch {
    return;
  }

  const json = parseWithSchema(Schema.Json, value);

  if (!json.ok || !isJsonObject(json.value)) return;

  const turn = parseWithSchema(
    storedStoryTurnSchema,
    Struct.omit(json.value, ['execution', 'warnings', 'diagnostics']),
  );

  if (!turn.ok || turn.value.turn_index !== index || turn.value.path !== path) return;

  const execution = parseWithSchema(storedCaseExecutionSchema, json.value.execution);

  return { turn: turn.value, execution: execution.ok ? execution.value : undefined };
});

/** Records a crash-interrupted case from consecutive receipts before marking its run terminal. */
const recoverStoryTurns = Effect.fn('recoverStoryTurns')(function* (
  root: string,
  run: RunRecord,
  store: RunStore,
) {
  if (run.labels?.stories !== 'true') return;

  const plan = yield* Effect.try({
    try: () => historicalPlan(run.configJson, run.id),
    catch: () =>
      new LocalError('project_read_failed', 'Could not read the interrupted run selection.'),
  });

  if (plan === null) return;

  for (const [testId, caseIds] of plan) {
    for (const caseId of caseIds) {
      const folder = join(STATE_DIRECTORY, 'stories', run.id, testId, caseId);
      const first = yield* readReceipt(root, join(folder, '0.json'), 0);

      if (first === undefined) continue;

      const existing = yield* store.getCase(run.id, testId, caseId).pipe(
        Effect.catchIf(
          (error) => error.code === 'CASE_NOT_FOUND',
          () => Effect.succeed(undefined),
        ),
      );

      if (existing !== undefined) continue;

      const turns: StoredStoryTurn[] = [first.turn];
      let execution = first.execution;

      for (let index = 1; ; index += 1) {
        const receipt = yield* readReceipt(root, join(folder, `${index}.json`), index);

        if (receipt === undefined) break;
        turns.push(receipt.turn);
        execution = receipt.execution ?? execution;
      }

      if (
        execution === undefined ||
        execution.caseId !== caseId ||
        execution.suiteName !== testId ||
        execution.request?.run_id !== run.id
      )
        continue;

      const metrics = turns.flatMap((turn) =>
        turn.metrics.map((metric) => ({
          ...metric,
          metricName: `${turn.turn_index}:${metric.metricName}`,
        })),
      );

      yield* store
        .recordCase(
          run.id,
          {
            outcome: 'invocation_error',
            caseId,
            suiteName: testId,
            request: execution.request,
            attempts: execution.attempts,
            startedAt: first.turn.started_at,
            durationMs: turns.reduce((total, turn) => total + turn.duration_ms, 0),
            expectedMetrics: metrics.map(({ metricName }) => metricName),
            diagnostics: { ...execution.diagnostics, storyTurns: turns },
            warnings: execution.warnings,
            errorCode: 'cancelled',
            errorMessage: 'The run was interrupted before the story finished.',
          },
          metrics,
        )
        .pipe(
          Effect.catchIf(
            (error) => error.code === 'CASE_CONFLICT' || error.code === 'RUN_FINALIZED',
            () => Effect.void,
          ),
        );
    }
  }
});

export { recoverStoryTurns };
