import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';

import { errnoCode } from './errno-code.js';

/** Retains unexpected signal-zero failures rather than declaring a live owner stale. */
class ProcessPresenceFailure extends Data.TaggedError('ProcessPresenceFailure')<{
  pid: number;
  code?: string;
  cause: unknown;
}> {}

/** Checks existence without delivering a signal; EPERM proves existence and ESRCH absence. */
const isProcessPresent = Effect.fn('isProcessPresent')(function* (pid: number) {
  return yield* Effect.try({
    try: () => {
      process.kill(pid, 0);

      return true;
    },
    catch: (cause) => new ProcessPresenceFailure({ pid, code: errnoCode(cause), cause }),
  }).pipe(
    Effect.catch((error) => {
      if (error.code === 'EPERM') return Effect.succeed(true);

      if (error.code === 'ESRCH') return Effect.succeed(false);

      return Effect.fail(error);
    }),
  );
});

const execFileAsync = promisify(execFile);

let ownStartIdentity: string | undefined;

/** Reads a start identity with a fixed locale and timezone for comparisons across CLI invocations. */
const processStartIdentity = Effect.fn('processStartIdentity')(function* (pid: number) {
  if (pid === process.pid && ownStartIdentity !== undefined) return ownStartIdentity;

  const identity = yield* Effect.tryPromise(() =>
    execFileAsync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      timeout: 2_000,
    }),
  ).pipe(
    Effect.map(({ stdout }) => stdout.trim() || undefined),
    Effect.orElseSucceed(() => undefined),
  );

  if (pid === process.pid) ownStartIdentity = identity;

  return identity;
});

export { isProcessPresent, processStartIdentity, ProcessPresenceFailure };
