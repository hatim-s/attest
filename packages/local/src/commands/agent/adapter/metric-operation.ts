import * as Data from 'effect/Data';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import type * as Effect from 'effect/Effect';
import { boundRelease, retainReleaseCause, withReleaseOutcome } from '@attest/executor/lifecycle';

/** Retains cleanup evidence without replacing a primary failure or defect. */
class MetricCleanupDiagnostics extends Context.Service<
  MetricCleanupDiagnostics,
  { cause: Cause.Cause<unknown> }
>()('attest/LocalMetricCleanupDiagnostics') {}

/** Reports release failure after success, retaining the completed operation's evidence. */
class MetricCleanupError<A = unknown> extends Data.TaggedError('LocalMetricCleanupError')<{
  readonly completed: A;
  readonly cleanupCause: Cause.Cause<unknown>;
  readonly cleanupConfirmed: false;
}> {
  constructor(completed: A, cleanupCause: Cause.Cause<unknown>) {
    super({ completed, cleanupCause, cleanupConfirmed: false });
  }
  override readonly message = 'Metric cleanup failed.';
}

/** Reports a release that did not settle within the bound, so cleanup is unconfirmed. */
class MetricCleanupUnconfirmed extends Data.TaggedError('LocalMetricCleanupUnconfirmed')<{
  readonly timeoutMs: number;
}> {
  override readonly message = `Metric cleanup is unconfirmed after ${this.timeoutMs} ms.`;
}

/** Captures every release Exit and selects the outcome according to R1 through R3. */
const withRelease = <A, E>(
  operation: Effect.Effect<A, E>,
  release: Effect.Effect<unknown, Error>,
): Effect.Effect<A, E | MetricCleanupError<A>> =>
  withReleaseOutcome(
    operation,
    boundRelease(release, 5_000, (timeoutMs) => new MetricCleanupUnconfirmed({ timeoutMs })),
    {
      onFailure: (cause, cleanup) => retainReleaseCause(cause, cleanup, MetricCleanupDiagnostics),
      onSuccess: (value, cleanup) => new MetricCleanupError(value, cleanup),
    },
  );

export { withRelease, MetricCleanupError, MetricCleanupDiagnostics };
