import * as Effect from 'effect/Effect';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const readProcessTable = promisify(execFile);

type CommandSignals = {
  onInterrupt: () => void;
  onForce: () => Promise<void> | undefined;
  outputSignal?: AbortSignal;
};

/** Kills detached groups whose leaders are still direct children of this CLI. */
const forceStopProcessGroups = async (): Promise<void> => {
  const { stdout } = await readProcessTable('/bin/ps', ['-Ao', 'pid=,ppid=,pgid='], {
    encoding: 'utf8',
    timeout: 5_000,
  });

  let failure: unknown;

  for (const row of stdout.trim().split('\n')) {
    const [pid, parent, group] = row.trim().split(/\s+/u).map(Number);

    if (pid === undefined || pid < 1 || pid !== group || parent !== process.pid) continue;

    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) failure = error;
    }
  }

  if (failure !== undefined)
    throw new Error('Could not signal every agent process group.', { cause: failure });
};

/** Owns command signal listeners until the command and any forced stop have settled. */
const withCommandSignals = <A, E, R>(
  run: (signal: AbortSignal) => Effect.Effect<A, E, R>,
  { onInterrupt, onForce, outputSignal }: CommandSignals,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const controller = new AbortController();
      let forced: Promise<void> | undefined;
      const abort = () => controller.abort();

      const interrupt = () => {
        if (controller.signal.aborted) {
          forced ??= onForce();

          return;
        }

        onInterrupt();
        abort();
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
            yield* Effect.promise(() => forced ?? Promise.resolve());
            process.off('SIGINT', interrupt);
            process.off('SIGTERM', abort);
            process.off('SIGHUP', abort);
            outputSignal?.removeEventListener('abort', abort);
            abort();
          }),
      );

      return yield* run(controller.signal);
    }),
  );

export { forceStopProcessGroups, withCommandSignals };
