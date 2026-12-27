import * as Effect from 'effect/Effect';
import * as Cause from 'effect/Cause';
import * as Exit from 'effect/Exit';
import { finishWithRelease } from '../../internal/lifecycle-cause.js';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { JsonValue } from '@attest/contracts';
import { StoreError } from '@attest/core';

import { projectStorePath } from '../../project/project-store-path.js';
import { LocalError, classifyForeignFailure } from '../../errors/index.js';
import { anchoredCall } from '../../internal/open-anchored.js';
import { parseJsonText, readSourceText } from '../../internal/source-text.js';
import { openStore, withStoreScope } from '../../store/index.js';
import { createRunIdentity } from '../../store/run-store.js';
import { detachEvalRun, registerEvalRun, unregisterEvalRun } from '../eval/eval-cancellation.js';
import { runStoreError } from '../../store/internal/store-diagnostics.js';
import { loadCommandProject } from '../project/load-command-project.js';
import type { ReadInput } from './authoring/types.js';
import { testNativeAgentConnection } from './adapter/test-native-agent.js';
import { findResource } from '../shared/resource-lookup.js';
import type { AgentTestCommandOptions } from './types.js';

type AgentTestInputOptions = {
  input?: string;
  inputFile?: string;
  readStdin: ReadInput;
  workingDirectory: string;
};

/** Reads the probe input from `--input` or `--input-file`; with neither, the input is `{}`. */
const readAgentTestInput = Effect.fn('readAgentTestInput')(function* (
  options: AgentTestInputOptions,
): Effect.fn.Return<JsonValue, LocalError> {
  if (options.input !== undefined && options.inputFile !== undefined) {
    return yield* new LocalError('cli_usage', 'Agent test input sources overlap.', {
      path: '--input',
      hint: 'Pass either `--input` or `--input-file`, not both.',
    });
  }

  const hint = 'Pass any valid JSON scalar, array, or object.';

  if (options.inputFile !== undefined) {
    const text = yield* readSourceText(options.inputFile, {
      path: '--input-file',
      readStdin: options.readStdin,
      workingDirectory: options.workingDirectory,
    });

    return yield* parseJsonText(text, { path: '--input-file', hint });
  }

  return options.input === undefined
    ? {}
    : yield* parseJsonText(options.input, { path: '--input', hint });
});

/** Probes one adapter, finalizing recorded evidence before the store owner closes. */
const runAgentTestCommand = Effect.fn('runAgentTestCommand')(function* (
  options: AgentTestCommandOptions,
) {
  const { request } = options;

  const loaded = yield* loadCommandProject({
    project: options.project,
    workingDirectory: options.workingDirectory,
  });

  const agent = yield* findResource('agent', loaded.agents, request.agent_id);

  const probe = (recording?: {
    runId: string;
    signal: AbortSignal;
    record: NonNullable<Parameters<typeof testNativeAgentConnection>[0]['onExecution']>;
  }) =>
    testNativeAgentConnection({
      agent,
      input: request.input,
      onExecution: recording?.record,
      onProgress: options.watch === true ? options.onProgress : undefined,
      projectRoot: loaded.root,
      runId: recording?.runId,
      signal: recording?.signal ?? options.signal,
    }).pipe(Effect.mapError(classifyForeignFailure));

  const storePath = projectStorePath(loaded.root);

  const result =
    request.record !== true
      ? yield* probe()
      : yield* withStoreScope((owner) =>
          Effect.gen(function* () {
            yield* anchoredCall('mkdir', dirname(storePath), () =>
              mkdir(dirname(storePath), { recursive: true }),
            ).pipe(Effect.mapError((error) => runStoreError(storePath, error)));
            const store = yield* openStore(storePath, owner);

            return yield* Effect.scoped(
              Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  const identity = createRunIdentity();
                  const registration = yield* registerEvalRun(loaded.root, identity.id);

                  const created = yield* Effect.exit(
                    store.runs.createRun(
                      {
                        schemaId: 'attest.agent-test',
                        configHash: loaded.projectHash,
                        configJson: JSON.stringify({
                          agent_id: agent.id,
                          project_hash: loaded.projectHash,
                        }),
                        labels: { agent_id: agent.id, kind: 'agent-probe' },
                      },
                      identity,
                    ),
                  );

                  if (Exit.isFailure(created)) {
                    yield* detachEvalRun(registration);

                    return yield* Effect.failCause(created.cause);
                  }

                  const run = created.value;

                  const signal =
                    options.signal === undefined
                      ? registration.signal
                      : AbortSignal.any([options.signal, registration.signal]);

                  const primary = yield* Effect.exit(
                    restore(
                      probe({
                        runId: run.id,
                        signal,
                        record: (execution) => store.runs.recordCase(run.id, execution, []),
                      }),
                    ),
                  );

                  const cancelled =
                    signal.aborted ||
                    (Exit.isFailure(primary) &&
                      (Cause.hasInterrupts(primary.cause) ||
                        primary.cause.reasons.some(
                          (reason) =>
                            Cause.isFailReason(reason) &&
                            reason.error instanceof LocalError &&
                            reason.error.code === 'cancelled',
                        )));

                  const release = yield* Effect.exit(
                    store.runs.finalizeRun(
                      run.id,
                      cancelled ? 'cancelled' : Exit.isSuccess(primary) ? 'completed' : 'failed',
                    ),
                  );

                  const unregistered = yield* Effect.exit(
                    Exit.isSuccess(release)
                      ? unregisterEvalRun(registration)
                      : detachEvalRun(registration),
                  );

                  const releases: readonly Exit.Exit<unknown, LocalError | StoreError>[] = [
                    release,
                    unregistered,
                  ];

                  const value = yield* finishWithRelease(primary, releases);

                  return { ...value, recorded_run_id: run.id };
                }),
              ),
            );
          }),
        ).pipe(
          Effect.mapError((error) =>
            error instanceof StoreError ? runStoreError(storePath, error) : error,
          ),
        );

  return {
    operation: 'agent-test' as const,
    projectHashAfter: loaded.projectHash,
    projectHashBefore: loaded.projectHash,
    result,
  };
});

export { readAgentTestInput, runAgentTestCommand };
