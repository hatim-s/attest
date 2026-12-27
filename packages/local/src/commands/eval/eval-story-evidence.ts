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
import { prepareEvalProjectFile } from './eval-project-path.js';
import type { WriterResult } from './eval-turn-writer.js';

type TurnIdentity = Pick<NonNullable<AgentRequest['story']>, 'turn_id' | 'turn_index'>;

/** Keeps the redacted turn in the case record and writes its crash receipt before continuing. */
const recordStoryTurn = Effect.fn('recordStoryTurn')(function* (
  projectRoot: string,
  runId: string,
  identity: TurnIdentity,
  { execution, metrics }: EvalCaseRunnerResult,
  generated?: WriterResult,
) {
  const path = `.attest/stories/${runId}/${execution.suiteName}/${execution.caseId}/${identity.turn_index}.json`;
  const message = 'Could not store story turn evidence.';

  const file = yield* prepareEvalProjectFile(projectRoot, path, {
    createDirectories: true,
    errorCode: 'output_write_failed',
    message,
  });

  const verdict = classifyCaseVerdict(execution, metrics);
  const response = execution.outcome === 'completed' ? execution.response : undefined;

  const fields = {
    ...identity,
    verdict,
    path,
    input: execution.request?.input,
    expected: execution.diagnostics.caseDefinition?.expected,
    artifacts: response?.artifacts ?? [],
    metrics,
    startedAt: execution.startedAt,
    durationMs: execution.durationMs,
    generated: generated?.generated,
  };

  let evidence: StoredStoryTurn;

  if (generated && 'error' in generated) {
    const { code, message } = generated.error;
    evidence = {
      ...fields,
      input: undefined,
      outcome: 'writer_failed',
      error: { code, message },
      generated: generated.generated,
    };
  } else if (execution.outcome !== 'completed') {
    const { code, message } = execution.invocationError;
    evidence = { ...fields, outcome: 'agent_failed', error: { code, message } };
  } else if (isAgentErrorResponse(execution.response)) {
    evidence = { ...fields, outcome: 'agent_failed', error: execution.response.error };
  } else {
    evidence = { ...fields, outcome: 'completed', output: execution.response.output };
  }

  const receipt =
    evidence.outcome === 'writer_failed'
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
    catch: (cause) => new LocalError('output_write_failed', message, { path, cause }),
  });

  return evidence;
});

export { recordStoryTurn };
