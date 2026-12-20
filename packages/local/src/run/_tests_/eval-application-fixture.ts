import type * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Deferred from 'effect/Deferred';
import * as Exit from 'effect/Exit';
import * as Cause from 'effect/Cause';
import type { EvalEvent } from '@attest/contracts';
import { withEvalApplication, EvalApplication } from '../../commands/eval/eval-application.js';
import { CancellationRegistry } from '../../commands/eval/eval-cancellation.js';
import { valueFromExit } from '../../internal/effect-exit.js';

type EvalApplicationServices = EvalApplication | CancellationRegistry;

/** One live eval application that several operations share, including its cancellation registry. */
type SharedEvalApplication = {
  /** Runs `operation` inside the application, with its stores and cancellation registry. */
  run: <A, E extends Error>(operation: Effect.Effect<A, E, EvalApplicationServices>) => Promise<A>;
  /** Releases the application once every source it produced has been drained. */
  close: () => Promise<void>;
};

/** Keeps a real native application alive from source acquisition through iterator completion. */
const evalApplicationFixture = async (
  operation: Effect.Effect<AsyncIterable<EvalEvent>, Error, EvalApplication | CancellationRegistry>,
): Promise<AsyncIterable<EvalEvent>> => {
  const done = Deferred.makeUnsafe<void>();
  let publish!: (source: AsyncIterable<EvalEvent>) => void;
  let reject!: (cause: unknown) => void;

  const ready = new Promise<AsyncIterable<EvalEvent>>((resolve, fail) => {
    publish = resolve;
    reject = fail;
  });

  const finished = Effect.runPromiseExit(
    withEvalApplication(
      Effect.gen(function* () {
        const source = yield* operation;
        publish(source);
        yield* Deferred.await(done);
      }),
    ),
  );

  void finished.then((exit) => {
    if (Exit.isFailure(exit)) reject(Cause.squash(exit.cause));
  });
  const source = await ready;

  return {
    async *[Symbol.asyncIterator]() {
      try {
        yield* source;
      } finally {
        await Effect.runPromiseExit(Deferred.succeed(done, undefined));
        const exit = await finished;

        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      }
    },
  };
};

/**
 * Opens one eval application that stays alive until `close`. Operations run through it share one
 * cancellation registry, so a cancel reaches a run's controller directly instead of through the
 * polled request file.
 */
const openSharedEvalApplication = async (): Promise<SharedEvalApplication> => {
  const done = Deferred.makeUnsafe<void>();
  let publish!: (context: Context.Context<EvalApplicationServices>) => void;
  let reject!: (cause: unknown) => void;

  const ready = new Promise<Context.Context<EvalApplicationServices>>((resolve, fail) => {
    publish = resolve;
    reject = fail;
  });

  const finished = Effect.runPromiseExit(
    withEvalApplication(
      Effect.gen(function* () {
        publish(yield* Effect.context<EvalApplicationServices>());
        yield* Deferred.await(done);
      }),
    ),
  );

  void finished.then((exit) => {
    if (Exit.isFailure(exit)) reject(Cause.squash(exit.cause));
  });
  const context = await ready;

  return {
    run: (operation) =>
      Effect.runPromiseExit(Effect.provideContext(operation, context)).then(valueFromExit),
    close: async () => {
      await Effect.runPromiseExit(Deferred.succeed(done, undefined));
      const exit = await finished;

      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
    },
  };
};

export { evalApplicationFixture, openSharedEvalApplication };
