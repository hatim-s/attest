import { writeFile } from 'node:fs/promises';
import * as Effect from 'effect/Effect';
import { isAgentErrorResponse, type AgentRequest } from '@attest/contracts';
import type { StoredStoryTurn } from '@attest/core';
import {
  classifyCaseVerdict,
  toStoredCaseExecution,
  type EvalCaseRunnerResult,
} from '@attest/runtime';

import { LocalError } from '../../errors/index.js';
import { STATE_DIRECTORY } from '../../project/state-directory.js';
import { prepareEvalProjectFile } from './eval-project-path.js';

type TurnIdentity = Pick<NonNullable<AgentRequest['story']>, 'turn_id' | 'turn_index'>;

/** Keeps the redacted turn in the case record and writes its crash receipt before continuing. */
const recordStoryTurn = Effect.fn('recordStoryTurn')(function* (
  projectRoot: string,
  identity: TurnIdentity,
  { execution, metrics }: EvalCaseRunnerResult,
  generated?: StoredStoryTurn['generated'],
) {
  const path = `${STATE_DIRECTORY}/stories/${execution.request.run_id}/${execution.suiteName}/${execution.caseId}/${identity.turn_index}.json`;
  const message = 'Could not store story turn evidence.';

  const file = yield* prepareEvalProjectFile(projectRoot, path, {
    createDirectories: true,
    errorCode: 'output_write_failed',
    message,
  });

  const verdict = classifyCaseVerdict(execution, metrics);
  const response = execution.outcome === 'completed' ? execution.response : undefined;

  const outcome =
    execution.outcome !== 'completed'
      ? {
          error: {
            code: execution.invocationError.code,
            message: execution.invocationError.message,
          },
        }
      : isAgentErrorResponse(execution.response)
        ? { error: execution.response.error }
        : { output: execution.response.output };

  const evidence: StoredStoryTurn = {
    ...identity,
    ...outcome,
    verdict,
    input: generated?.status === 'failed' ? undefined : execution.request.input,
    artifacts: response?.artifacts ?? [],
    metrics,
    startedAt: execution.startedAt,
    durationMs: execution.durationMs,
    generated,
  };

  yield* Effect.tryPromise({
    try: () =>
      writeFile(
        file,
        JSON.stringify({ ...evidence, execution: toStoredCaseExecution(execution) }),
        {
          flag: 'wx',
          mode: 0o600,
          flush: true,
        },
      ),
    catch: (cause) => new LocalError('output_write_failed', message, { path, cause }),
  });

  return { receipt: { ...identity, verdict, path }, evidence };
});

export { recordStoryTurn };
