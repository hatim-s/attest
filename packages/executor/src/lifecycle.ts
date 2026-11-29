import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Option from 'effect/Option';

/** Sends interruption to the owner as an abort request and joins the child before reporting it. */
const withCancellationOwner = <A, E>(
  operation: (signal: AbortSignal) => Effect.Effect<A, E>,
  abortReason: () => Error,
  interrupted: (cause: Cause.Cause<E>, child: Exit.Exit<A, E>) => Cause.Cause<E>,
): Effect.Effect<A, E> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const controller = new AbortController();

      const child = yield* Effect.forkChild(operation(controller.signal), {
        uninterruptible: true,
      });

      const waiting = yield* Effect.exit(restore(Fiber.join(child)));

      if (Exit.isSuccess(waiting)) return waiting.value;

      if (!Cause.hasInterrupts(waiting.cause)) return yield* Effect.failCause(waiting.cause);
      controller.abort(abortReason());
      const completed = yield* Fiber.await(child);

      return yield* Effect.failCause(interrupted(waiting.cause, completed));
    }),
  );

/** Runs release after the primary Exit and lets the owner report its outcome. */
const withReleaseOutcome = <A, E, CleanupError>(
  operation: Effect.Effect<A, E>,
  release: Effect.Effect<unknown, Error>,
  outcome: {
    readonly onFailure: (cause: Cause.Cause<E>, cleanup: Cause.Cause<Error>) => Cause.Cause<E>;
    readonly onSuccess: (value: A, cleanup: Cause.Cause<Error>) => CleanupError;
  },
): Effect.Effect<A, E | CleanupError> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const primary = yield* Effect.exit(restore(operation));
      const cleanup = yield* Effect.exit(release);

      if (Exit.isFailure(primary)) {
        return yield* Effect.failCause(
          Exit.isFailure(cleanup) ? outcome.onFailure(primary.cause, cleanup.cause) : primary.cause,
        );
      }

      if (Exit.isFailure(cleanup))
        return yield* Effect.fail(outcome.onSuccess(primary.value, cleanup.cause));

      return primary.value;
    }),
  );

/** Retains distinct receipts from each primary branch and any repeated release failures. */
const retainReleaseCause = <E, Id>(
  cause: Cause.Cause<E>,
  cleanup: Cause.Cause<Error>,
  diagnostics: Context.Key<Id, { cause: Cause.Cause<unknown> }>,
): Cause.Cause<E> => {
  const previous = new Set(
    cause.reasons.flatMap((reason) => {
      const receipt = Context.getOrUndefined(Cause.reasonAnnotations(reason), diagnostics);

      return receipt === undefined ? [] : [receipt.cause];
    }),
  );

  return Cause.annotate(
    cause,
    Context.make(diagnostics, {
      cause: Cause.fromReasons([
        ...[...previous].flatMap((receipt) => receipt.reasons),
        ...cleanup.reasons,
      ]),
    }),
    { overwrite: true },
  );
};

/** Makes release observation interruptible so the deadline can report unconfirmed cleanup. */
const boundRelease = (
  release: Effect.Effect<unknown, Error>,
  timeoutMs: number,
  onTimeout: (timeoutMs: number) => Error,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const settled = yield* Effect.timeoutOption(Effect.interruptible(release), timeoutMs);

    if (Option.isNone(settled)) return yield* Effect.fail(onTimeout(timeoutMs));
  });

export { withCancellationOwner, withReleaseOutcome, retainReleaseCause, boundRelease };
