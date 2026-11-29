import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { withCancellationOwner, withReleaseOutcome } from '../lifecycle.js';
import { EnvironmentOperationError } from './environment-error.js';

/** Retains cleanup evidence without replacing a primary failure or defect. */
class EnvironmentCleanupDiagnostics extends Context.Service<
  EnvironmentCleanupDiagnostics,
  { cause: Cause.Cause<unknown> }
>()('attest/EnvironmentCleanupDiagnostics') {}

/** Reports release failure after success, retaining the completed operation's evidence. */
class EnvironmentCleanupError<A = unknown> extends Error {
  readonly cleanupConfirmed = false;
  constructor(
    readonly completed: A,
    readonly cleanupCause: Cause.Cause<unknown>,
  ) {
    super('Environment cleanup failed.', { cause: cleanupCause });
  }
}

/** Adapts one foreign SDK or filesystem operation, keeping the rejection as the error's cause. */
const foreign = <A>(
  operation: (signal: AbortSignal) => PromiseLike<A>,
): Effect.Effect<A, EnvironmentOperationError> =>
  Effect.tryPromise({
    try: (signal) => operation(signal),
    catch: (cause) => EnvironmentOperationError.from(cause, 'foreign_operation_failed'),
  });

/** Keeps the completed child Exit when cancellation wins the caller's wait. */
class EnvironmentOperationEvidence extends Context.Service<
  EnvironmentOperationEvidence,
  { exit: Exit.Exit<unknown, unknown> }
>()('attest/EnvironmentOperationEvidence') {}

/** Reads release failures without exposing environment annotation keys to consumers. */
const getEnvironmentCleanupCause = (
  cause: Cause.Cause<unknown>,
): Cause.Cause<unknown> | undefined => {
  const releases = cause.reasons.flatMap((reason) => {
    const annotations = Cause.reasonAnnotations(reason);
    const cleanup = Context.getOrUndefined(annotations, EnvironmentCleanupDiagnostics)?.cause;
    const completed = Context.getOrUndefined(annotations, EnvironmentOperationEvidence)?.exit;

    const retained =
      completed !== undefined && Exit.isFailure(completed)
        ? getEnvironmentCleanupCause(completed.cause)
        : undefined;

    return [
      ...(cleanup?.reasons ?? []),
      ...(reason._tag === 'Fail' && reason.error instanceof EnvironmentCleanupError
        ? reason.error.cleanupCause.reasons
        : []),
      ...(retained?.reasons ?? []),
    ];
  });

  return releases.length === 0 ? undefined : Cause.fromReasons(releases);
};

/** Turns fiber cancellation into an owner input and joins evidence before returning interruption. */
const ownOperation = <A, E>(
  operation: (signal: AbortSignal) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  withCancellationOwner(
    operation,
    () => new Error('Environment owner interrupted.'),
    (cause, exit) => Cause.annotate(cause, Context.make(EnvironmentOperationEvidence, { exit })),
  );

/** Captures every release Exit and selects the outcome according to R1 through R3. */
const withRelease = <A, E>(
  operation: Effect.Effect<A, E>,
  release: Effect.Effect<unknown, Error>,
): Effect.Effect<A, E | EnvironmentCleanupError<A>> =>
  // Accepted environment work must settle even when its caller is interrupted.
  Effect.uninterruptible(
    withReleaseOutcome(operation, release, {
      onFailure: (cause, cleanup) =>
        Cause.annotate(
          cause,
          Context.make(EnvironmentCleanupDiagnostics, {
            cause: Cause.combine(
              Context.getOrUndefined(Cause.annotations(cause), EnvironmentCleanupDiagnostics)
                ?.cause ?? Cause.empty,
              cleanup,
            ),
          }),
          { overwrite: true },
        ),
      onSuccess: (value, cleanup) => new EnvironmentCleanupError(value, cleanup),
    }),
  );

export {
  foreign,
  withRelease,
  ownOperation,
  EnvironmentCleanupError,
  EnvironmentCleanupDiagnostics,
  EnvironmentOperationEvidence,
  getEnvironmentCleanupCause,
};
