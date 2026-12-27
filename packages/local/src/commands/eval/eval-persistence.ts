import { finishWithRelease } from '../../internal/lifecycle-cause.js';
import * as Effect from 'effect/Effect';
import { createHash, randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';

import { AGENT_PROTOCOL, EVAL_RUN_SCHEMA_ID, type AgentRequest } from '@attest/contracts';
import { diffRuns, StoreError, type AttestStore, type StoredCaseExecution } from '@attest/core';
import {
  toStoredCaseExecution,
  type EvalArtifactWriter,
  type EvalBaselineAdapter,
  type EvalJUnitPayload,
  type EvalPersistenceAdapter,
} from '@attest/runtime';

import { redactTransportText } from '@attest/executor/invoke';

import { LocalError } from '../../errors/index.js';
import { PROJECT_STORE_PATH } from '../../project/project-store-path.js';
import { storeProblemMessage } from '../../store/internal/store-diagnostics.js';
import { redactAgentRequest, redactCaseDefinition } from '../agent/adapter/evidence-redaction.js';
import { resolveCaseSecrets } from './eval-case-secrets.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';

/** Binds immutable eval records and raw runner evidence to the existing SQLite run-store schema. */
const createEvalPersistenceAdapter = (
  store: AttestStore,
  {
    cases,
    projectRoot,
    storePath = PROJECT_STORE_PATH,
  }: {
    cases: readonly ResolvedEvalCaseInput[];
    projectRoot: string;
    storePath?: string;
  },
): EvalPersistenceAdapter<ResolvedEvalCaseInput> => {
  const describeFailure =
    (operation: string) =>
    <E extends Error>(error: E) => {
      if (
        !(error instanceof StoreError) ||
        error.code === 'RUN_START_FAILED' ||
        error.code === 'PROJECT_UNLOADABLE'
      )
        return error;

      return new StoreError(error.code, storeProblemMessage(storePath, error, operation), {
        cause: error,
      });
    };

  return {
    createRun: (run) =>
      Effect.gen(function* () {
        let labels: NonNullable<Parameters<AttestStore['runs']['createRun']>[0]['labels']> = {
          kind: 'eval',
          snapshot_hash: run.snapshot_hash,
        };

        const agentIds = run.effective_command.resolved.agent_ids;

        if (agentIds !== undefined) labels = { ...labels, agent_ids: agentIds.join(',') };

        if (cases.some((entry) => entry.case.story !== undefined))
          labels = { ...labels, stories: 'true' };

        if (run.snapshot.first_turn_only) labels = { ...labels, first_turn_only: 'true' };

        if (run.snapshot.selection !== undefined) {
          labels = { ...labels, selection_total: String(run.snapshot.selection.total_cases) };
          labels = { ...labels, selection_selected: String(run.snapshot.selection.selected_cases) };
        }

        let createdRun: Parameters<AttestStore['runs']['createRun']>[0] = {
          schemaId: EVAL_RUN_SCHEMA_ID,
          configHash: run.snapshot_hash,
          configJson: JSON.stringify(run),
          labels,
        };

        if (run.git?.commit !== undefined) {
          createdRun = { ...createdRun, gitSha: run.git.commit };
        }

        if (run.git?.branch !== undefined) {
          createdRun = { ...createdRun, gitBranch: run.git.branch };
        }

        yield* store.runs
          .createRun(createdRun, { id: run.run_id, createdAt: run.created_at })
          .pipe(Effect.mapError(describeFailure('start a run in')));
      }),
    recordCase: (runId, record) =>
      Effect.gen(function* () {
        if (record.kind === 'executed') {
          yield* store.runs.recordCase(
            runId,
            toStoredCaseExecution(record.execution),
            record.metrics,
            record.execution.effectiveInputHash,
          );

          return;
        }

        const payload = record.resolved_case.payload;

        let request: AgentRequest = {
          protocol: AGENT_PROTOCOL,
          run_id: runId,
          case_id: payload.case_id,
          input: payload.case.input,
        };

        if (payload.case.params !== undefined) {
          request = { ...request, params: payload.case.params };
        }

        const secrets = yield* resolveCaseSecrets(payload, projectRoot);

        const skippedExecution: StoredCaseExecution = {
          attempts: [],
          caseId: payload.case_id,
          diagnostics: { caseDefinition: redactCaseDefinition(payload.case, secrets) },
          durationMs: record.normalized.duration_ms,
          errorCode: record.error.code,
          errorMessage: redactTransportText(record.error.message, secrets),
          expectedMetrics: payload.metrics.map(({ metric }) => metric.id),
          outcome: record.normalized.outcome === 'cancelled' ? 'cancelled' : 'invocation_error',
          request: redactAgentRequest(request, secrets),
          startedAt: record.normalized.started_at,
          suiteName: payload.test_id,
          warnings: [],
        };

        yield* store.runs.recordCase(runId, skippedExecution, []);
      }).pipe(Effect.mapError(describeFailure('record a case in'))),
    finalizeRun: (runId, status, _summary, reason) =>
      Effect.gen(function* () {
        yield* store.runs
          .finalizeRun(runId, status, reason)
          .pipe(Effect.mapError(describeFailure('finalize a run in')));
      }),
  };
};

/** Uses the existing run-store diff engine after the candidate run has been fully recorded. */
const createEvalBaselineAdapter = (store: AttestStore): EvalBaselineAdapter => ({
  diffRuns: ({ baselineRunId, candidateRunId }) =>
    Effect.gen(function* () {
      return yield* diffRuns(store.runs, baselineRunId, candidateRunId);
    }),
});

/** Verifies the engine-provided JUnit integrity metadata before publishing any bytes. */
const verifyJUnitPayload = Effect.fn('verifyJUnitPayload')(function* (payload: EvalJUnitPayload) {
  const { bytes, hash } = yield* Effect.try({
    try: () => ({
      bytes: Buffer.byteLength(payload.contents, 'utf8'),
      hash: createHash('sha256').update(payload.contents, 'utf8').digest('hex'),
    }),
    catch: (cause) =>
      new LocalError('output_write_failed', 'JUnit integrity metadata is invalid.', { cause }),
  });

  if (bytes !== payload.byte_length || hash !== payload.sha256) {
    return yield* new LocalError('output_write_failed', 'JUnit integrity metadata is invalid.');
  }
});

/** Publishes JUnit through a synced sibling temporary file and one atomic rename. */
const createEvalArtifactWriter = (outputPath: string): EvalArtifactWriter => ({
  writeJUnitAtomically: (_path, payload) =>
    Effect.uninterruptibleMask(() =>
      Effect.gen(function* () {
        yield* verifyJUnitPayload(payload);

        const temporaryPath = `${outputPath}.${randomUUID()}.tmp`;

        const io = <A>(operation: () => Promise<A>) =>
          Effect.tryPromise({
            try: operation,
            catch: (cause) =>
              new LocalError(
                'output_write_failed',
                `Could not write JUnit output to ${outputPath}.`,
                {
                  path: outputPath,
                  cause,
                  hint: 'Check free space and directory permissions, or pass a writable file path to --junit.',
                },
              ),
          });

        // The stage is owned before open; acquisition remains masked through handle installation.
        let handle: Awaited<ReturnType<typeof open>> | undefined;
        let published = false;

        const primary = yield* Effect.exit(
          Effect.gen(function* () {
            handle = yield* io(() => open(temporaryPath, 'wx', 0o600));
            const opened = handle;
            yield* io(() => opened.writeFile(payload.contents, 'utf8'));
            yield* io(() => opened.sync());
            yield* io(() => opened.close());
            handle = undefined;
            yield* io(() => rename(temporaryPath, outputPath));
            published = true;
          }),
        );

        const closed = yield* Effect.exit(
          handle === undefined ? Effect.void : io(() => handle!.close()),
        );

        const removed = yield* Effect.exit(
          published
            ? Effect.void
            : io(() => unlink(temporaryPath)).pipe(
                Effect.catchIf(
                  (error) => {
                    const cause = error.cause;

                    return cause instanceof Error && 'code' in cause && cause.code === 'ENOENT';
                  },
                  () => Effect.void,
                ),
              ),
        );

        return yield* finishWithRelease(primary, [closed, removed]);
      }),
    ),
});

export { createEvalArtifactWriter, createEvalBaselineAdapter, createEvalPersistenceAdapter };
