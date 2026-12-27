import * as Effect from 'effect/Effect';

type CommandSignals = {
  onInterrupt: (runId: string) => void;
  onForce: (runId: string) => Promise<void>;
  outputSignal?: AbortSignal;
};

type CommandSignalState =
  | { state: 'running'; runId?: string }
  | { state: 'cancelling'; runId?: string; announced: boolean }
  | { state: 'forcing'; runId?: string; pending: Promise<void> };

type CommandSignalControl = {
  signal: AbortSignal;
  setActiveRun: (id: string | undefined) => void;
};

/** Owns signals and run identity until cancellation and forced stops settle. */
const withCommandSignals = <A, E, R>(
  run: (control: CommandSignalControl) => Effect.Effect<A, E, R>,
  { onInterrupt, onForce, outputSignal }: CommandSignals,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const controller = new AbortController();
      let state: CommandSignalState = { state: 'running' };

      const abort = () => {
        if (state.state === 'running')
          state = { state: 'cancelling', runId: state.runId, announced: false };

        controller.abort();
      };

      const interrupt = () => {
        const { runId } = state;

        if (state.state === 'running' || (state.state === 'cancelling' && !state.announced)) {
          if (runId !== undefined) onInterrupt(runId);
          state = { state: 'cancelling', runId, announced: true };
          controller.abort();

          return;
        }

        if (runId === undefined) return;

        const pending =
          state.state === 'forcing'
            ? Promise.all([state.pending, onForce(runId)]).then(() => undefined)
            : onForce(runId);

        state = { state: 'forcing', runId, pending };
      };

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on('SIGINT', interrupt);
          process.on('SIGTERM', abort);
          process.on('SIGHUP', abort);
          outputSignal?.addEventListener('abort', abort, { once: true });

          if (outputSignal?.aborted) abort();
        }),
        () =>
          Effect.gen(function* () {
            process.off('SIGINT', interrupt);
            process.off('SIGTERM', abort);
            process.off('SIGHUP', abort);
            outputSignal?.removeEventListener('abort', abort);

            if (state.state === 'forcing')
              yield* Effect.promise(() =>
                state.state === 'forcing' ? state.pending : Promise.resolve(),
              );

            abort();
          }),
      );

      return yield* run({
        signal: controller.signal,
        setActiveRun: (runId) => {
          state = { ...state, runId };
        },
      });
    }),
  );

export { withCommandSignals };
