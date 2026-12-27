import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';

import { valueFromExit } from '../../../internal/effect-exit.js';
import { withProjectLock, type ProjectLockHandle } from '../project-lock.js';

/** Keeps the production lock scope open until a test has observed the held generation. */
const holdProjectLock = async (root: string) => {
  const acquired = Deferred.makeUnsafe<ProjectLockHandle>();
  const released = Deferred.makeUnsafe<void>();

  const completion = Effect.runPromiseExit(
    withProjectLock(root, (lock) =>
      Effect.sync(() => {
        Deferred.doneUnsafe(acquired, Effect.succeed(lock));
      }).pipe(Effect.andThen(Deferred.await(released))),
    ),
  ).then(valueFromExit);

  const lock = await Promise.race([
    Effect.runPromise(Deferred.await(acquired)),
    completion.then(() => {
      throw new Error('The project lock closed before the test could observe it.');
    }),
  ]);

  return {
    ...lock,
    release: async () => {
      Deferred.doneUnsafe(released, Effect.void);
      await completion;
    },
  };
};

export { holdProjectLock };
