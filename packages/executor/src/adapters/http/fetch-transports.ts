import * as Effect from 'effect/Effect';
import { abortedError } from '../../errors.js';
import { DEFAULT_ATTEMPT_MS } from '../../internal/agent-defaults.js';
import type { StreamHttpTransport } from '../stream/stream-transport.js';
import type { HttpJsonTransport } from './http-client.js';
import { withHttpCleanup } from './http-effects.js';
import { openGuardedResponse, type GuardedHttpFetch } from './guarded-response.js';
import { openWebStream } from '../stream/web-stream-request.js';
import { readWebJson } from './web-response-body.js';
import { followHttpRedirects } from './same-origin.js';

/** Adapts guarded host fetch. The host owns DNS pinning and connect deadlines. */
const createFetchHttpTransports = (guardedFetch: GuardedHttpFetch) => {
  const requestJson: HttpJsonTransport = Effect.fn('http.guardedJson')(function* (request, policy) {
    return yield* followHttpRedirects(request, (current) =>
      Effect.gen(function* () {
        if (policy.attemptSignal.aborted)
          return yield* Effect.fail(abortedError(policy.callerSignal, 'Mapped HTTP request'));

        const opened = yield* openGuardedResponse(
          guardedFetch,
          current,
          policy.attemptSignal,
          policy.firstByteTimeoutMs,
        ).pipe(
          Effect.mapError((error) =>
            policy.attemptSignal.aborted
              ? abortedError(policy.callerSignal, 'Mapped HTTP request', {
                  cause: error,
                  applicationStarted: error.applicationStarted,
                })
              : error,
          ),
        );

        const parsed = yield* withHttpCleanup(readWebJson(opened.response, policy), [
          Effect.sync(opened.release),
        ]);

        return {
          ...parsed,
          status: opened.response.status,
          headers: Object.fromEntries(opened.response.headers),
          url: new URL(current.url),
        };
      }),
    );
  });

  const requestStream: StreamHttpTransport = (agent, request, signal) =>
    openWebStream(
      guardedFetch,
      request,
      signal,
      agent.timeouts?.first_byte_ms ?? agent.timeouts?.attempt_ms ?? DEFAULT_ATTEMPT_MS,
    );

  return { requestJson, requestStream };
};

export { createFetchHttpTransports, type GuardedHttpFetch };
