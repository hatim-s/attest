# @tasdiq/client

Host this next to an async agent. It accepts tasdiq's `callback` trigger, answers `202`, runs your
handler and posts the `tasdiq.agent-completion` back. Depends only on `@tasdiq/contracts` and Effect.

Install the client in your agent project. It brings Effect 4.1.2 for its runner and
protocols.

```sh
npm install @tasdiq/client@alpha
```

The examples below import Effect directly. In a new runner project, run
`npm install effect@4.1.2` to use the same version as the runner.

```ts
import { Effect } from 'effect';
import { createAgentRunner } from '@tasdiq/client';
import { serveCallbackRunner } from '@tasdiq/client/node';
import { createPiHandler } from '@tasdiq/client/pi';

/** Owns the listener and accepted invocations until an operator requests shutdown. */
const program = Effect.scoped(
  Effect.gen(function* () {
    const triggerToken = process.env.TASDIQ_TRIGGER_TOKEN;

    // A missing token is a deployment mistake, so stop the process instead of recovering.
    if (triggerToken === undefined)
      return yield* Effect.die(new Error('Set TASDIQ_TRIGGER_TOKEN.'));

    const runner = yield* createAgentRunner({
      handler: createPiHandler({
        model: process.env.PI_MODEL,
        env: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY },
      }),
      triggerToken,
    });

    const served = yield* serveCallbackRunner(runner, { port: 8790 });
    console.log(`Pi runner listening on ${served.url}`);
    yield* Effect.callback<void>((resume) => {
      const stop = () => resume(Effect.void);
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);

      return Effect.sync(() => {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      });
    });
    yield* served.close();
    yield* runner.close();
  }),
);

await Effect.runPromise(program);
```

- `@tasdiq/client`: `createAgentRunner`, a scoped native runner with a Web-standard request operation for Node, Bun and Workers.
- `@tasdiq/client/node`: `serveCallbackRunner` over `node:http` and `collectArtifacts` for a directory.
- `@tasdiq/client/pi`: `createPiHandler`, which drives `pi --mode rpc` and returns the final text,
  an `tasdiq.trace` and the files Pi changed.

A handler's failure type is `AgentHandlerError`. Fail with
`new AgentHandlerError({ message, cause })`, and map your own tagged errors with
`Effect.mapError((e) => new AgentHandlerError({ message: e.message, cause: e }))`. Only `message` is
sent to Tasdiq, as a `handler_failed` completion; `cause` stays local in `runner.receipts`. The Pi
`workspace` option follows the same rule.

```ts
import { Effect } from 'effect';
import { AgentHandlerError, type AgentHandler } from '@tasdiq/client';

const handler: AgentHandler = (invocation) =>
  Effect.tryPromise({
    try: () => callMyAgent(invocation.input),
    catch: (cause) => new AgentHandlerError({ message: 'The agent call failed.', cause }),
  }).pipe(Effect.map((output) => ({ output })));
```

The Pi handler requires `pi` and `ps` on `PATH`. Its process-group cleanup check uses
`ps -axo pgid=,stat=`; install procps on Linux. Missing or unsupported `ps` makes cleanup
unconfirmed, so the runner reports `handler_failed` even if Pi completed successfully.

The [integration guide](https://github.com/hatim-s/attest/blob/main/docs/integrations/tasdiq-client.md) covers the trigger and completion
contract, limits, error codes and the trace mapping. The [Pi runner](https://github.com/hatim-s/attest/blob/main/packages/client/examples/pi-runner.ts) runs as a separate process. The [Pi extension](https://github.com/hatim-s/attest/blob/main/packages/client/examples/pi-extension-tasdiq-hook.ts) posts completion from inside Pi.

The runner accepts trigger bodies up to 10 MiB by default. If an agent resource sets
`limits.request_bytes` higher, set `requestBodyLimitBytes` on `createAgentRunner` to a
matching or larger byte count. The receiver limit must be a positive safe integer.
