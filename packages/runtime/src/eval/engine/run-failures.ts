import { AttestError } from '@attest/contracts';
import type { RunFailureReason } from '@attest/contracts';
import { StoreError } from '@attest/core';
import type * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { EvalEngineError, isCleanupUncertain } from '../errors.js';
import { observe, ordinaryError } from '../lifecycle.js';

const messages = {
  create: 'Eval run creation failed.',
  start: 'Eval start event emission failed.',
  orchestration: 'Eval orchestration failed.',
  case_evidence: 'Eval case runner failed.',
  case_storage: 'Eval case persistence failed.',
  case_event: 'Eval case event emission failed.',
  cleanup: 'Eval runner cleanup failed.',
  baseline: 'Baseline diff failed.',
  baseline_missing: 'Baseline adapter is not configured.',
  junit: 'JUnit publication failed.',
  junit_missing: 'JUnit artifact writer is not configured.',
  delivery: 'Eval event delivery failed.',
  before_run: 'The before_run hook failed.',
  after_run: 'The after_run hook failed.',
  finalize: 'Eval run finalization failed.',
  reconcile: 'Eval run failure reconciliation failed.',
  publish: 'Eval terminal event emission failed.',
} as const;

type RunStep = keyof typeof messages;

type RunFailure = {
  step: RunStep;
  code: 'run_failed' | 'output_write_failed' | 'case_evidence' | 'cleanup_warning';
  message: string;
  cause?: Cause.Cause<Error>;
};

const isHook = (step: RunStep) => step === 'before_run' || step === 'after_run';

const isPublicHookFailure = (error: unknown): error is AttestError =>
  error instanceof AttestError && error.code === 'run_failed';

/** Projects declared diagnostics while keeping foreign errors in private lifecycle evidence. */
const describeRunFailure = (
  step: RunStep,
  cause?: Cause.Cause<Error>,
  caseKey?: string,
): RunFailure => {
  const error = cause === undefined ? undefined : ordinaryError(cause);
  let code: RunFailure['code'] = step === 'case_evidence' ? 'case_evidence' : 'run_failed';
  let message: string = messages[step];

  if (error instanceof StoreError || error instanceof EvalEngineError) {
    message = error.message;
  }

  if (isHook(step)) {
    const hook = error instanceof AggregateError ? error.errors.find(isPublicHookFailure) : error;

    if (isPublicHookFailure(hook)) message = hook.message;
  }

  if (step === 'junit' && error instanceof AttestError && error.code === 'output_write_failed') {
    code = 'output_write_failed';
    message = error.message;
  }

  if (step === 'cleanup' && isCleanupUncertain(error, 'all')) {
    code = 'cleanup_warning';
    message = 'Attest could not confirm runner cleanup.';
  }

  if (caseKey !== undefined) message = `Could not save case ${caseKey}. ${message}`;

  return { step, code, message, cause };
};

/** Appends phase failures and retains the full native Cause for the run owner. */
const createRunFailureRecorder = () => {
  const failures: RunFailure[] = [];

  const record = (step: RunStep, cause?: Cause.Cause<Error>, caseKey?: string) => {
    const failure = describeRunFailure(step, cause, caseKey);
    failures.push(failure);

    return failure;
  };

  const attempt = <A>(step: RunStep, operation: () => Effect.Effect<A, Error>) =>
    Effect.gen(function* () {
      const exit = yield* observe(operation);

      if (Exit.isFailure(exit)) record(step, exit.cause);

      return exit;
    });

  const recorded: readonly RunFailure[] = failures;

  return { failures: recorded, record, attempt };
};

/** Keeps hook failures with the stored run even when cancellation has priority in the CLI. */
const storedReasonFor = (failures: readonly RunFailure[]): RunFailureReason | undefined => {
  const message = failures
    .flatMap(({ step, message }) => (isHook(step) ? [message] : []))
    .join(' ');

  if (message.length > 0) return { code: 'hook_failed', message };
};

export { createRunFailureRecorder, describeRunFailure, storedReasonFor, type RunFailure };
