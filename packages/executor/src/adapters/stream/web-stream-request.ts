import * as Effect from 'effect/Effect';
import { AgentInvocationError } from '../../errors.js';
import { withHttpCleanup } from '../http/http-effects.js';
import { openGuardedResponse, type GuardedHttpFetch } from '../http/guarded-response.js';
import type { MaterializedHttpRequest } from '../http/request-template.js';
import { STREAM_DRAIN_BYTES, STREAM_DRAIN_MS } from './stream-drain.js';
import { makeStreamReader } from './stream-reader.js';
import type { StreamHttpResponse } from './stream-transport.js';

/** Transfers guarded headers to a single reader owner with bounded, joined cancellation. */
const openWebStream = Effect.fn('stream.webHeaders')(function* (
  guardedFetch: GuardedHttpFetch,
  request: MaterializedHttpRequest,
  signal: AbortSignal,
  firstByteMs: number,
) {
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const opened = yield* restore(
        openGuardedResponse(guardedFetch, request, signal, firstByteMs),
      );

      // Reader acquisition may defect, but the accepted response must still be released.
      const acquired = yield* Effect.exit(Effect.sync(() => opened.response.body?.getReader()));

      if (acquired._tag === 'Failure')
        return yield* withHttpCleanup(Effect.failCause(acquired.cause), [
          Effect.tryPromise({
            try: () => opened.response.body?.cancel() ?? Promise.resolve(),
            catch: (cause) =>
              new AgentInvocationError('network', 'Streaming body cancel failed.', { cause }),
          }).pipe(Effect.interruptible, Effect.timeout(100)),
          Effect.sync(opened.release),
        ]);
      const reader = acquired.value;

      const owner = makeStreamReader(() =>
        reader === undefined ? Promise.resolve({ done: true, value: undefined }) : reader.read(),
      );

      const close = withHttpCleanup(Effect.void, [
        ...(reader === undefined
          ? []
          : [
              Effect.tryPromise({
                try: () => reader.cancel(),
                catch: (cause) =>
                  new AgentInvocationError('network', 'Streaming body cancel failed.', { cause }),
              }).pipe(Effect.interruptible, Effect.timeout(100)),
              owner.awaitRead,
              Effect.sync(() => reader.releaseLock()),
            ]),
        Effect.sync(opened.release),
      ]);

      // Cancelling an unfinished fetch body drops its connection, so read a short tail first.
      const drain = Effect.gen(function* () {
        let discarded = 0;

        while (reader !== undefined && discarded <= STREAM_DRAIN_BYTES) {
          const item = yield* owner.read;

          if (item.done) return true;
          discarded += item.value.byteLength;
        }

        return reader === undefined;
      }).pipe(
        Effect.interruptible,
        Effect.timeout(STREAM_DRAIN_MS),
        Effect.orElseSucceed(() => false),
      );

      return {
        status: opened.response.status,
        headers: Object.fromEntries(opened.response.headers),
        read: owner.read,
        close,
        finish: withHttpCleanup(drain, [close]),
      } satisfies StreamHttpResponse;
    }),
  );
});

export { openWebStream };
