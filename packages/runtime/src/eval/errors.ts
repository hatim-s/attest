import * as Data from 'effect/Data';

import { foreignMessage } from '@tasdiq/contracts';
import type { StoredMetricEvaluation } from '@tasdiq/core';
import type { CaseExecution } from './types.js';

const MAXIMUM_ERROR_MESSAGE_LENGTH = 512;

/**
 * Names the step that stopped a case once it had evidence worth keeping. `evaluation` is the metric
 * runner itself, and the others are hooks.
 */
type EvalCaseStage = 'before_case' | 'after_agent' | 'evaluation' | 'after_evaluation';

type EvalEngineReason =
  | 'event_count_cap'
  | 'event_byte_cap'
  | 'cancelled_before_admission'
  | 'owner_interrupted'
  | 'deadline_exceeded'
  | 'worker_unusable'
  | 'case_mismatch';

const EVAL_ENGINE_MESSAGES = {
  event_count_cap: 'Eval event count cap was exceeded.',
  event_byte_cap: 'Eval event byte cap was exceeded.',
  cancelled_before_admission: 'The run ended before this case started.',
  owner_interrupted: 'Eval owner interrupted.',
  deadline_exceeded: 'Eval run deadline exceeded.',
  worker_unusable: 'An earlier case on this worker failed, so this case did not run.',
  case_mismatch: 'The case runner returned the result of a different case.',
} as const satisfies Record<EvalEngineReason, string>;

/** A failure the eval engine raises itself; also the abort reason passed to case signals. */
class EvalEngineError extends Data.TaggedError('EvalEngineError')<{
  readonly reason: EvalEngineReason;
}> {
  override readonly message = EVAL_ENGINE_MESSAGES[this.reason];
}

/** Retains completed stage evidence when a lifecycle hook stops the remaining case work. */
class EvalCaseStageError extends Error {
  constructor(
    readonly stage: EvalCaseStage,
    readonly execution: CaseExecution,
    readonly metrics: readonly StoredMetricEvaluation[],
    cause: unknown,
  ) {
    super(foreignMessage(cause, `Eval ${stage} hook failed.`), { cause });
    this.name = 'EvalCaseStageError';
  }
}

/**
 * Reports whether an error, or anything it aggregates or wraps, says process cleanup was not
 * confirmed. Errors from other packages signal this through a `cleanupConfirmed: false` field.
 * At the run boundary, every aggregated error must be uncertainty before it becomes a warning.
 */
const isCleanupUncertain = (cause: unknown, mode: 'any' | 'all' = 'any'): boolean => {
  if (!(cause instanceof Error)) {
    return false;
  }

  // A wrapper can mark the combined cleanup uncertain even when one member is a real failure.
  if (mode === 'all' && cause instanceof AggregateError)
    return (
      cause.errors.length > 0 && cause.errors.every((error) => isCleanupUncertain(error, mode))
    );

  if ('cleanupConfirmed' in cause && cause.cleanupConfirmed === false) return true;

  if (
    cause instanceof AggregateError &&
    cause.errors.some((error) => isCleanupUncertain(error, mode))
  )
    return true;

  return isCleanupUncertain(cause.cause, mode);
};

/** Bounds thrown values to short messages so infrastructure diagnostics never carry raw evidence. */
const safeErrorMessage = (cause: unknown, fallback: string): string => {
  const message = foreignMessage(cause, fallback);

  if (message.length <= MAXIMUM_ERROR_MESSAGE_LENGTH) {
    return message;
  }

  return `${message.slice(0, MAXIMUM_ERROR_MESSAGE_LENGTH - 3)}...`;
};

export {
  EvalCaseStageError,
  EvalEngineError,
  isCleanupUncertain,
  safeErrorMessage,
  type EvalCaseStage,
};
