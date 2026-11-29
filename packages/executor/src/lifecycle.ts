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

/** Builds release after the primary settles and passes both original Exits to the owner on release failure. */
const withReleaseExits = <A, E, R, E2, R2, CleanupError>(
  operation: Effect.Effect<A, E, R>,
  release: () => Effect.Effect<unknown, E2, R2>,
  onCleanupFailure: (
    primary: Exit.Exit<A, E>,
    cleanup: Exit.Failure<unknown, E2>,
  ) => Effect.Effect<A, CleanupError>,
): Effect.Effect<A, E | CleanupError, R | R2> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const primary = yield* Effect.exit(restore(operation));
      const cleanup = yield* Effect.exit(release());

      return yield* Exit.isFailure(cleanup) ? onCleanupFailure(primary, cleanup) : primary;
    }),
  );

/** Runs release after the primary Exit and lets the owner report its outcome. */
const withReleaseOutcome = <A, E, CleanupError, R = never, E2 = Error, R2 = never>(
  operation: Effect.Effect<A, E, R>,
  release: Effect.Effect<unknown, E2, R2>,
  outcome: {
    readonly onFailure: (cause: Cause.Cause<E>, cleanup: Cause.Cause<E2>) => Cause.Cause<E>;
    readonly onSuccess: (value: A, cleanup: Cause.Cause<E2>) => CleanupError;
  },
): Effect.Effect<A, E | CleanupError, R | R2> =>
  withReleaseExits(
    operation,
    () => release,
    (primary, cleanup): Effect.Effect<A, E | CleanupError> =>
      Exit.isFailure(primary)
        ? Effect.failCause(outcome.onFailure(primary.cause, cleanup.cause))
        : Effect.fail(outcome.onSuccess(primary.value, cleanup.cause)),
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

/** Keeps the complete runtime cause when a foreign Promise boundary cannot represent it. */
class EffectBoundaryFailure extends Error {
  readonly _tag = 'EffectBoundaryFailure';

  readonly effectCause: Cause.Cause<unknown>;

  constructor(effectCause: Cause.Cause<unknown>) {
    super('The Effect operation did not complete normally.', { cause: effectCause });
    this.effectCause = effectCause;
  }
}

/**
 * Unwraps a native Exit for an existing throwing or Promise boundary.
 * Preserves the original typed error for instanceof and errno checks.
 */
const valueFromExit = <A, E extends Error>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isSuccess(exit)) return exit.value;

  if (!Cause.hasDies(exit.cause) && !Cause.hasInterrupts(exit.cause)) {
    for (const reason of exit.cause.reasons) {
      if (Cause.isFailReason(reason)) {
        Object.defineProperty(reason.error, 'effectCause', {
          value: exit.cause,
          configurable: true,
        });
        throw reason.error;
      }
    }
  }

  throw new EffectBoundaryFailure(exit.cause);
};

export {
  withCancellationOwner,
  withReleaseOutcome,
  withReleaseExits,
  retainReleaseCause,
  boundRelease,
  EffectBoundaryFailure,
  valueFromExit,
};
