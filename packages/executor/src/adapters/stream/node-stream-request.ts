import * as Effect from 'effect/Effect';
import { AgentInvocationError, abortedError } from '../../errors.js';
import { resolveTimeouts } from '../../internal/agent-defaults.js';
import {
  closePinnedResponse,
  openPinnedRequest,
  releasePinnedResponse,
} from '../http/pinned-request.js';
import { resolveSafeHttpUrl } from '../http/url-security.js';
import { withHttpCleanup } from '../http/http-effects.js';
import { STREAM_DRAIN_BYTES, STREAM_DRAIN_MS } from './stream-drain.js';
import { makeStreamReader } from './stream-reader.js';
import type { StreamHttpTransport } from './stream-transport.js';
import { describeNetworkFailure } from '../../internal/network-failure.js';

/** Opens the local DNS-pinned transport; stream parsing stays shared with other hosts. */
const openNodeStream: StreamHttpTransport = Effect.fn('stream.nodeHeaders')(
  function* (agent, materialized, signal, options) {
    const { connectMs: connectTimeoutMs, firstByteMs } = resolveTimeouts(agent.timeouts);

    const resolved = yield* resolveSafeHttpUrl(materialized.url, {
      timeoutMs: connectTimeoutMs,
      signal,
      callerSignal: options.signal,
    });

    if (
      (options.secrets?.length ?? 0) > 0 &&
      resolved.url.protocol !== 'https:' &&
      !resolved.loopback
    ) {
      return yield* Effect.fail(
        new AgentInvocationError('network', 'Streaming secrets require HTTPS except on loopback.'),
      );
    }

    const { response } = yield* openPinnedRequest(resolved, {
      method: materialized.method,
      headers: materialized.headers,
      body: materialized.body,
      signal,
      firstByteTimeoutMs: firstByteMs,
      connectTimeoutMs,
      errors: {
        aborted: () => abortedError(options.signal, 'Streaming invocation'),
        firstByteTimeout: () =>
          new AgentInvocationError('timeout', 'Streaming HTTP first byte timed out.'),
        connectTimeout: () =>
          new AgentInvocationError('timeout', 'Streaming HTTP connection timed out.'),
        failed: (cause) =>
          new AgentInvocationError(
            'network',
            describeNetworkFailure('Streaming HTTP transport failed', cause, resolved.url.host),
            { cause },
          ),
      },
    });

    const status = response.statusCode ?? 0;

    const iterator = response[Symbol.asyncIterator]();
    // IncomingMessage has no text encoding, so every chunk is a Buffer.
    const owner = makeStreamReader((): Promise<IteratorResult<Uint8Array>> => iterator.next());

    return {
      status,
      headers: {
        'content-type': String(response.headers['content-type'] ?? ''),
        'retry-after': response.headersDistinct['retry-after']?.[0] ?? '',
      },
      read: owner.read,
      close: withHttpCleanup(Effect.void, [closePinnedResponse(response), owner.awaitRead]),
      finish: withHttpCleanup(
        releasePinnedResponse(response, {
          drainMs: STREAM_DRAIN_MS,
          drainBytes: STREAM_DRAIN_BYTES,
        }),
        [owner.awaitRead],
      ),
    };
  },
);

export { openNodeStream };
