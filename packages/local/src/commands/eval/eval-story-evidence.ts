import { writeFile } from 'node:fs/promises';
import * as Effect from 'effect/Effect';
import { isAgentErrorResponse, type AgentRequest } from '@tasdiq/contracts';
import type { StoredStoryTurn } from '@tasdiq/core';
import {
  classifyCaseVerdict,
  toStoredCaseExecution,
  type EvalCaseRunnerResult,
} from '@tasdiq/runtime';

import { LocalError } from '../../errors/index.js';
import { prepareProjectFile } from '../../project/project-path.js';
import { STATE_DIRECTORY } from '../../project/state-directory.js';
import type { WriterResult } from './eval-turn-writer.js';

type TurnIdentity = Pick<NonNullable<AgentRequest['story']>, 'turn_id' | 'turn_index'>;

/** What one turn produced. A hook error is given only when the agent did not fail itself. */
type TurnEvidence = EvalCaseRunnerResult & { hookError?: { code: string; message: string } };

/** Keeps the redacted turn in the case record and writes its crash receipt before continuing. */
const recordStoryTurn = Effect.fn('recordStoryTurn')(function* (
  projectRoot: string,
  runId: string,
  identity: TurnIdentity,
  { execution, metrics, hookError }: TurnEvidence,
  generated?: WriterResult,
) {
  const path = `${STATE_DIRECTORY}/stories/${runId}/${execution.suiteName}/${execution.caseId}/${identity.turn_index}.json`;
  const message = 'Could not store story turn evidence.';

  const file = yield* prepareProjectFile(projectRoot, path, {
    createDirectories: true,
    errorCode: 'output_write_failed',
    message,
  });

  const verdict = hookError === undefined ? classifyCaseVerdict(execution, metrics) : 'error';
  const response = execution.outcome === 'completed' ? execution.response : undefined;

  const fields = {
    ...identity,
    verdict,
    path,
    input: execution.request?.input,
    expected: execution.diagnostics.caseDefinition?.expected,
    artifacts: response?.artifacts ?? [],
    metrics,
    started_at: execution.startedAt,
    duration_ms: execution.durationMs,
    generated: generated?.generated,
  };

  let evidence: StoredStoryTurn;

  if (generated && 'error' in generated) {
    const { code, message } = generated.error;
    evidence = {
      ...fields,
      input: undefined,
      ended_by: 'writer_error',
      error: { code, message },
      generated: generated.generated,
    };
  } else if (hookError) {
    evidence = {
      ...fields,
      ended_by: 'hook_error',
      error: hookError,
      output: response && !isAgentErrorResponse(response) ? response.output : undefined,
    };
  } else if (execution.outcome !== 'completed') {
    const { code, message } = execution.invocationError;
    evidence = { ...fields, ended_by: 'agent_error', error: { code, message } };
  } else if (isAgentErrorResponse(execution.response)) {
    evidence = { ...fields, ended_by: 'agent_error', error: execution.response.error };
  } else {
    evidence = { ...fields, ended_by: 'output', output: execution.response.output };
  }

  const receipt =
    evidence.ended_by === 'writer_error'
      ? {
          ...evidence,
          warnings: execution.warnings,
          diagnostics:
            generated && 'error' in generated ? generated.evidence.diagnostics : undefined,
        }
      : { ...evidence, execution: toStoredCaseExecution(execution) };

  yield* Effect.tryPromise({
    try: () =>
      writeFile(file, JSON.stringify(receipt), {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      }),
    catch: (cause) => new LocalError('output_write_failed', message, { file: path, cause }),
  });

  return evidence;
});

export { recordStoryTurn };
