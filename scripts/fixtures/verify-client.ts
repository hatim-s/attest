import { createAgentRunner } from '@tasdiq/client';
import { Effect } from 'effect';

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const runner = yield* createAgentRunner({
        triggerToken: 'release-check',
        handler: (invocation) => Effect.succeed({ output: invocation.input }),
      });

      yield* runner.close();
    }),
  ),
);
