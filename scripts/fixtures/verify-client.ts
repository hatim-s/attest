import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createAgentRunner } from '@attest/client';
import { Effect } from 'effect';

const consumerRequire = createRequire(import.meta.url);

const clientRequire = createRequire(import.meta.resolve('@attest/client'));

assert.equal(clientRequire.resolve('effect'), consumerRequire.resolve('effect'));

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
