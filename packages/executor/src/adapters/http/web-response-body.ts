import * as Effect from 'effect/Effect';
import { AgentInvocationError, abortedError } from '../../errors.js';
import { parseJson } from '../../internal/json-value.js';
import { observeBodyRead, withHttpCleanup } from './http-effects.js';
import { createResponseBodyCollector } from './response-body-evidence.js';
import type { HttpClientPolicy } from './http-client.js';
import { describeNetworkFailure } from '../../internal/network-failure.js';

/** Reads foreign body chunks one at a time, preserving capped evidence before closing the reader. */
const readWebJson = Effect.fn('http.webJson')(function* (
  response: Response,
  policy: HttpClientPolicy,
) {
  const reader = response.body?.getReader();

  const collected = createResponseBodyCollector(policy.responseCapBytes, policy.secrets);

  const primary = Effect.gen(function* () {
    while (reader !== undefined) {
      if (policy.attemptSignal.aborted)
        return yield* Effect.fail(abortedError(policy.callerSignal, 'HTTP request'));

      const next = Effect.tryPromise({
        try: () => reader.read(),
        catch: (cause) =>
          new AgentInvocationError(
            'network',
            describeNetworkFailure('HTTP response body failed', cause),
            { cause },
          ),
      });

      const item = yield* observeBodyRead(next, {
        signal: policy.attemptSignal,
        idleMs: policy.responseBodyTimeoutMs,
        idleMessage: 'HTTP response body timed out.',
        onAbort: () => abortedError(policy.callerSignal, 'HTTP request'),
      });

      if (item.done) break;
      const rawExcerpt = collected.append(item.value);

      if (rawExcerpt !== undefined)
        return yield* Effect.fail(
          new AgentInvocationError(
            'output_cap_exceeded',
            `HTTP agent response exceeds the ${policy.responseCapBytes}-byte output cap.`,
            { rawExcerpt },
          ),
        );
    }

    const payload = collected.finish().toString('utf8');
    const rawExcerpt = collected.excerpt(payload);

    if (response.status < 200 || response.status >= 300) return { raw: null, rawExcerpt };

    const raw = yield* Effect.try({
      try: () => parseJson(payload),
      catch: (cause) =>
        new AgentInvocationError(
          'invalid_envelope',
          'HTTP agent response body is not valid JSON.',
          { cause, rawExcerpt },
        ),
    });

    return { raw, rawExcerpt };
  });

  return yield* withHttpCleanup(
    primary.pipe(
      Effect.mapError(
        (error) =>
          new AgentInvocationError(error.code, error.message, {
            ...error,
            cause: error.cause,
            applicationStarted: true,
          }),
      ),
    ),
    reader === undefined
      ? []
      : [
          Effect.tryPromise({
            try: () => reader.cancel(),
            catch: (cause) =>
              new AgentInvocationError('network', 'HTTP response body cancel failed.', { cause }),
          }).pipe(Effect.interruptible, Effect.timeout(100)),
          Effect.sync(() => reader.releaseLock()),
        ],
  );
});

export { readWebJson };
