import * as Data from 'effect/Data';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Result from 'effect/Result';

import {
  boundRelease,
  retainReleaseCause,
  withCancellationOwner,
  withReleaseOutcome,
} from '@attest/executor/lifecycle';

import { MetricOperationError } from '../errors.js';

const CLEANUP_TIMEOUT_MS = 5_000;

/** Retains cleanup evidence without replacing a primary failure or defect. */
class MetricCleanupDiagnostics extends Context.Service<
  MetricCleanupDiagnostics,
  { cause: Cause.Cause<unknown> }
>()('attest/MetricCleanupDiagnostics') {}

/** Reports release failure after success, retaining the completed operation's evidence. */
class MetricCleanupError<A = unknown> extends Data.TaggedError('MetricCleanupError')<{
  readonly completed: A;
  readonly cleanupCause: Cause.Cause<unknown>;
  readonly cleanupConfirmed: false;
}> {
  constructor(completed: A, cleanupCause: Cause.Cause<unknown>) {
    super({ completed, cleanupCause, cleanupConfirmed: false });
  }
  override readonly message = 'Metric cleanup failed.';
}

/** Reports a release that did not finish within its bound, so cleanup cannot be confirmed. */
class MetricCleanupUnconfirmed extends Data.TaggedError('MetricCleanupUnconfirmed')<{
  readonly timeoutMs: number;
}> {
  override readonly message = `Metric cleanup is unconfirmed after ${this.timeoutMs} ms.`;
}

/** Keeps defects, interruptions and resource-release receipts out of metric-result conversion. */
const mustPropagateMetricCause = <E>(cause: Cause.Cause<E>): boolean =>
  Cause.hasDies(cause) || Cause.hasInterrupts(cause) || hasMetricCleanupFailure(cause);

/** Selects the first typed failure only when the entire Cause can become a metric result. */
const metricFailure = <E>(cause: Cause.Cause<E>): Result.Result<E, Cause.Cause<E>> =>
  mustPropagateMetricCause(cause) ? Result.fail(cause) : Cause.findError(cause);

/** Adapts one foreign SDK or filesystem operation, retaining the rejection as `cause` and its message. */
const foreign = <A>(operation: (signal: AbortSignal) => PromiseLike<A>) =>
  Effect.tryPromise({
    try: (signal) => operation(signal),
    catch: (cause) => new MetricOperationError({ reason: 'foreign', cause }),
  });

/** Keeps the completed child Exit when cancellation wins the caller's wait. */
class MetricOperationEvidence extends Context.Service<
  MetricOperationEvidence,
  { exit: Exit.Exit<unknown, Error> }
>()('attest/MetricOperationEvidence') {}

/** Checks direct and joined-operation cleanup before a shared judge call may be retried. */
const hasMetricCleanupFailure = (cause: Cause.Cause<unknown>): boolean =>
  cause.reasons.some((reason) => {
    const annotations = Cause.reasonAnnotations(reason);
    const completed = Context.getOrUndefined(annotations, MetricOperationEvidence)?.exit;

    return (
      Context.getOrUndefined(annotations, MetricCleanupDiagnostics) !== undefined ||
      (reason._tag === 'Fail' && reason.error instanceof MetricCleanupError) ||
      (completed !== undefined &&
        Exit.isFailure(completed) &&
        hasMetricCleanupFailure(completed.cause))
    );
  });

/** Keeps joined metric evidence attached to the caller's interruption. */
const ownOperation = <A>(
  operation: (signal: AbortSignal) => Effect.Effect<A, Error>,
): Effect.Effect<A, Error> =>
  withCancellationOwner(
    operation,
    () => new MetricOperationError({ reason: 'owner_interrupted' }),
    (cause, exit) => Cause.annotate(cause, Context.make(MetricOperationEvidence, { exit })),
  );

/** Captures every release Exit and selects the outcome according to R1 through R3. */
const withRelease = <A, E>(
  operation: Effect.Effect<A, E>,
  release: Effect.Effect<unknown, Error>,
): Effect.Effect<A, E | MetricCleanupError<A>> =>
  withReleaseOutcome(operation, release, {
    onFailure: (cause, cleanup) => retainReleaseCause(cause, cleanup, MetricCleanupDiagnostics),
    onSuccess: (value, cleanup) => new MetricCleanupError(value, cleanup),
  });

/** Attempts every release and retains all failures, including defects, in one Cause. */
const releaseAll = (releases: readonly Effect.Effect<unknown, Error>[]) =>
  Effect.gen(function* () {
    let cause: Cause.Cause<Error> = Cause.empty;

    for (const release of releases) {
      const exit = yield* Effect.exit(
        boundRelease(
          release,
          CLEANUP_TIMEOUT_MS,
          (timeoutMs) => new MetricCleanupUnconfirmed({ timeoutMs }),
        ),
      );

      if (Exit.isFailure(exit))
        cause = Cause.fromReasons([...cause.reasons, ...exit.cause.reasons]);
    }

    if (cause.reasons.length > 0) return yield* Effect.failCause(cause);
  });

export {
  mustPropagateMetricCause,
  metricFailure,
  hasMetricCleanupFailure,
  releaseAll,
  foreign,
  withRelease,
  ownOperation,
  MetricCleanupError,
  MetricCleanupDiagnostics,
  MetricOperationEvidence,
};
