import * as Effect from 'effect/Effect';
import { observeBodyRead, withHttpCleanup } from './http-effects.js';
import { parseJson } from '../../internal/json-value.js';
import type { JsonValue } from '@tasdiq/contracts';

import type { IncomingMessage } from 'node:http';

import type { RawExcerpt } from '@tasdiq/contracts';

import { AgentInvocationError, abortedError } from '../../errors.js';
import { closePinnedResponse, openPinnedRequest } from './pinned-request.js';
import type { MaterializedHttpRequest } from './request-template.js';
import { createResponseBodyCollector } from './response-body-evidence.js';
import { followHttpRedirects } from './same-origin.js';
import { resolveSafeHttpUrl } from './url-security.js';
import { describeNetworkFailure } from '../../internal/network-failure.js';

type HttpClientPolicy = {
  attemptSignal: AbortSignal;
  callerSignal?: AbortSignal;
  connectTimeoutMs: number;
  firstByteTimeoutMs: number;
  responseBodyTimeoutMs: number;
  responseCapBytes: number;
  secrets: readonly string[];
};

/** One bounded response whose body is kept as bytes for callers that do not expect JSON. */
type HttpResponse = {
  body: Buffer;
  headers: Record<string, string>;
  rawExcerpt: RawExcerpt;
  status: number;
  url: URL;
};

type HttpJsonResponse = Omit<HttpResponse, 'body'> & { raw: JsonValue };

/** A host-supplied transport must enforce endpoint security and the supplied limits. */
type HttpJsonTransport = (
  request: MaterializedHttpRequest,
  policy: HttpClientPolicy,
) => Effect.Effect<HttpJsonResponse, AgentInvocationError>;

const abortError = (policy: HttpClientPolicy): AgentInvocationError =>
  abortedError(policy.callerSignal, 'Mapped HTTP request');

const normalizeHeaders = (headers: NodeJS.Dict<string | string[]>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(headers)
      .filter((entry): entry is [string, string | string[]] => entry[1] !== undefined)
      .map(([name, value]) => [
        name.toLowerCase(),
        Array.isArray(value) ? value.join(', ') : value,
      ]),
  );

const isSuccessStatus = (status: number): boolean => status >= 200 && status < 300;

/** Reads one response body while enforcing cancellation, idle, and aggregate byte caps. */
const readResponseBody = Effect.fn('http.readBody')(function* (
  response: IncomingMessage,
  policy: HttpClientPolicy,
): Effect.fn.Return<{ body: Buffer; rawExcerpt: RawExcerpt }, AgentInvocationError> {
  const collected = createResponseBodyCollector(policy.responseCapBytes, policy.secrets);
  // IncomingMessage yields Buffer chunks when no encoding is installed.
  const iterator = response[Symbol.asyncIterator]();

  const primary = Effect.gen(function* () {
    for (;;) {
      if (policy.attemptSignal.aborted) return yield* Effect.fail(abortError(policy));

      const next = Effect.tryPromise({
        try: () => iterator.next(),
        catch: (cause) =>
          new AgentInvocationError(
            'network',
            describeNetworkFailure('Mapped HTTP response body failed', cause),
            { cause },
          ),
      });

      const item = yield* observeBodyRead(next, {
        signal: policy.attemptSignal,
        idleMs: policy.responseBodyTimeoutMs,
        idleMessage: 'Mapped HTTP response body timed out.',
        onAbort: () => abortError(policy),
      });

      if (item.done) break;
      // Node's binary IncomingMessage iterator returns Buffer when no encoding is set.
      const chunk: unknown = item.value;

      if (!Buffer.isBuffer(chunk))
        return yield* Effect.die(new Error('Binary HTTP response yielded a non-Buffer chunk.'));
      const rawExcerpt = collected.append(chunk);

      if (rawExcerpt !== undefined)
        return yield* Effect.fail(
          new AgentInvocationError(
            'output_cap_exceeded',
            `Mapped HTTP response exceeds the ${policy.responseCapBytes}-byte response cap.`,
            { rawExcerpt },
          ),
        );
    }

    const body = collected.finish();

    return { body, rawExcerpt: collected.excerpt(body.toString('utf8')) };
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
    [closePinnedResponse(response)],
  );
});

/** Performs one DNS-pinned request and returns its bounded body. */
const requestOnce = Effect.fn('http.requestOnce')(function* (
  request: MaterializedHttpRequest,
  policy: HttpClientPolicy,
): Effect.fn.Return<HttpResponse, AgentInvocationError> {
  if (policy.attemptSignal.aborted) return yield* Effect.fail(abortError(policy));

  const resolved = yield* resolveSafeHttpUrl(request.url, {
    timeoutMs: policy.connectTimeoutMs,
    signal: policy.attemptSignal,
    callerSignal: policy.callerSignal,
  });

  if (policy.secrets.length > 0 && resolved.url.protocol !== 'https:' && !resolved.loopback) {
    return yield* Effect.fail(
      new AgentInvocationError(
        'network',
        'Mapped HTTP secrets require HTTPS except for explicit loopback endpoints.',
      ),
    );
  }

  const opened = yield* openPinnedRequest(resolved, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal: policy.attemptSignal,
    firstByteTimeoutMs: policy.firstByteTimeoutMs,
    connectTimeoutMs: policy.connectTimeoutMs,
    errors: {
      aborted: () => abortError(policy),
      firstByteTimeout: () =>
        new AgentInvocationError('timeout', 'Mapped HTTP first byte timed out.'),
      connectTimeout: () =>
        new AgentInvocationError('timeout', 'Mapped HTTP connection timed out.'),
      failed: (cause) =>
        new AgentInvocationError(
          'network',
          describeNetworkFailure('Mapped HTTP transport failed', cause, resolved.url.host),
          { cause },
        ),
    },
  });

  const { response } = opened;
  const { body, rawExcerpt } = yield* readResponseBody(response, policy);

  return {
    body,
    headers: normalizeHeaders(response.headers),
    rawExcerpt,
    status: response.statusCode ?? 0,
    url: resolved.url,
  };
});

/** Follows only bounded, method-preserving, same-origin redirects and returns the body bytes. */
const requestHttp = Effect.fn('http.request')(function* (
  request: MaterializedHttpRequest,
  policy: HttpClientPolicy,
): Effect.fn.Return<HttpResponse, AgentInvocationError> {
  return yield* followHttpRedirects(request, (current) => requestOnce(current, policy));
});

/** Sends one request like requestHttp. Only a success body is parsed as JSON; others stay evidence. */
const requestJson: HttpJsonTransport = Effect.fn('http.requestJson')(function* (request, policy) {
  const { body, ...response } = yield* requestHttp(request, policy);

  if (!isSuccessStatus(response.status)) return { ...response, raw: null };

  return {
    ...response,
    raw: yield* Effect.try({
      try: () => parseJson(body.toString('utf8')),
      catch: (cause) =>
        new AgentInvocationError('invalid_envelope', 'Mapped HTTP response is not valid JSON.', {
          cause,
          rawExcerpt: response.rawExcerpt,
        }),
    }),
  };
});

export {
  requestHttp,
  requestJson,
  type HttpClientPolicy,
  type HttpJsonResponse,
  type HttpJsonTransport,
  type HttpResponse,
};
