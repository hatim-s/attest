import * as Effect from 'effect/Effect';
import { request as httpRequest, type IncomingMessage, type ClientRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { TLSSocket } from 'node:tls';

import { AgentInvocationError } from '../../errors.js';
import { withHttpCleanup } from './http-effects.js';
import type { ResolvedHttpUrl } from './url-security.js';

/** What the server sent first: ordinary response headers or an accepted protocol upgrade. */
type PinnedResponse =
  | { kind: 'response'; response: IncomingMessage }
  | { kind: 'upgrade'; response: IncomingMessage; socket: Duplex; head: Buffer };

type PinnedRequestOptions = {
  method: string;
  headers: Record<string, string>;
  body?: string;
  /** Only WebSocket handshakes may transfer ownership of an upgraded socket. */
  allowUpgrade?: boolean;
  /** Aborts the request until the first response arrives. */
  signal: AbortSignal;
  /** Deadline for the first response or upgrade after the request is sent. */
  firstByteTimeoutMs: number;
  /** Optional deadline for connecting the socket, including the TLS handshake. */
  connectTimeoutMs?: number;
  /** Each transport names its own failures. */
  errors: {
    aborted: () => AgentInvocationError;
    firstByteTimeout: () => AgentInvocationError;
    connectTimeout?: () => AgentInvocationError;
    failed: (cause: Error) => AgentInvocationError;
  };
};

const MAX_NATIVE_TIMEOUT_MS = 2_147_483_647;

// A keep-alive socket handed straight to a queued request may lack the reusedSocket flag.
const handshakenSockets = new WeakSet<Socket>();

/** Frames the bytes actually sent, even if an imported header described the original body. */
const bodyHeaders = (headers: Record<string, string>, body: string) => ({
  ...Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !['content-length', 'transfer-encoding'].includes(name.toLowerCase()),
    ),
  ),
  'content-length': String(Buffer.byteLength(body)),
});

/**
 * Sends a request to the address `resolveSafeHttpUrl` already validated, so a second DNS answer
 * can never redirect the connection. Resolves when the first response or upgrade arrives; the
 * caller then owns the response body and its own deadlines.
 */
const openPinnedRequest = (
  resolved: ResolvedHttpUrl,
  options: PinnedRequestOptions,
): Effect.Effect<PinnedResponse, AgentInvocationError> => {
  const { errors, signal } = options;

  if (signal.aborted) return Effect.fail(errors.aborted());
  const secure = resolved.url.protocol === 'https:';

  const transport = secure ? httpsRequest : httpRequest;

  return Effect.suspend(() => {
    let dispatched = false;

    const classify = (error: AgentInvocationError): AgentInvocationError =>
      dispatched
        ? new AgentInvocationError(error.code, error.message, {
            ...error,
            cause: error.cause,
            applicationStarted: true,
          })
        : error;

    let outgoing: ClientRequest | undefined;
    let received: PinnedResponse | undefined;
    let transferred = false;
    let removeAbort = (): void => {};

    const headers = Effect.callback<PinnedResponse, AgentInvocationError>((resume) => {
      const resolve = (value: PinnedResponse): void => {
        received = value;
        resume(Effect.succeed(value));
      };

      const reject = (error: AgentInvocationError): void => resume(Effect.fail(classify(error)));
      let settled = false;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let detachConnect = (): void => {};

      const stopConnectTimer = (): void => {
        clearTimeout(connectTimer);
        detachConnect();
      };

      const request = transport(resolved.url, {
        method: options.method,
        headers:
          options.body === undefined ? options.headers : bodyHeaders(options.headers, options.body),
        lookup: (_hostname, lookupOptions, callback) => {
          if (lookupOptions.all)
            return callback(null, [{ address: resolved.address, family: resolved.family }]);

          return callback(null, resolved.address, resolved.family);
        },
      });

      outgoing = request;

      const settle = (outcome: () => void): void => {
        if (settled) return;
        settled = true;
        stopConnectTimer();
        outcome();
      };

      const failWith = (error: AgentInvocationError): void => {
        if (settled) return;
        request.destroy();
        settle(() => reject(error));
      };

      const abort = (): void => failWith(errors.aborted());

      const { connectTimeout } = errors;
      const { connectTimeoutMs } = options;

      if (
        connectTimeout !== undefined &&
        connectTimeoutMs !== undefined &&
        connectTimeoutMs <= options.firstByteTimeoutMs
      ) {
        const deadline = performance.now() + connectTimeoutMs;

        const schedule = (): void => {
          const remaining = Math.ceil(deadline - performance.now());

          if (remaining <= 0) failWith(connectTimeout());
          else connectTimer = setTimeout(schedule, Math.min(remaining, MAX_NATIVE_TIMEOUT_MS));
        };

        schedule();
      }

      request.once('socket', (socket) => {
        if (settled) return;

        const connected = (): void => {
          dispatched = true;
          stopConnectTimer();
        };

        const handshaken =
          request.reusedSocket ||
          handshakenSockets.has(socket) ||
          (socket instanceof TLSSocket && socket.authorized);

        // TCP can connect before the peer sends any TLS handshake records.
        if (secure && !handshaken) {
          const secureConnected = (): void => {
            handshakenSockets.add(socket);
            connected();
          };

          socket.once('secureConnect', secureConnected);
          detachConnect = (): void => {
            socket.removeListener('secureConnect', secureConnected);
          };
        } else if (socket.connecting) {
          socket.once('connect', connected);
          detachConnect = (): void => {
            socket.removeListener('connect', connected);
          };
        } else connected();
      });
      request.once('finish', () => {
        dispatched = true;
      });
      request.once('response', (response) => {
        if (settled) {
          response.destroy();

          return;
        }

        settle(() => resolve({ kind: 'response', response }));
      });
      request.once('upgrade', (response, socket, head) => {
        if (settled) {
          response.destroy();
          socket.destroy();

          return;
        }

        if (options.allowUpgrade !== true) {
          socket.destroy();
          settle(() => reject(errors.failed(new Error('Unexpected HTTP protocol upgrade.'))));

          return;
        }

        settle(() => resolve({ kind: 'upgrade', response, socket, head }));
      });
      // Stays attached after settlement so a late socket error cannot become an uncaught event.
      request.on('error', (error) => settle(() => reject(errors.failed(error))));
      removeAbort = (): void => signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, { once: true });

      if (signal.aborted) {
        abort();

        return;
      }

      if (options.body !== undefined) request.write(options.body);
      request.end();

      return Effect.sync(() => {
        settled = true;
        stopConnectTimer();
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: options.firstByteTimeoutMs,
        orElse: () => Effect.fail(classify(errors.firstByteTimeout())),
      }),
    );

    return withHttpCleanup(
      Effect.gen(function* () {
        const opened = yield* headers;
        transferred = true;

        return opened;
      }),
      [
        Effect.sync(() => removeAbort()),
        Effect.suspend(() => {
          if (transferred || outgoing === undefined) return Effect.void;
          const request = outgoing;

          return Effect.callback<void>((resume) => {
            const closed = (): void => resume(Effect.void);
            request.once('close', closed);
            received?.response.destroy();

            if (received?.kind === 'upgrade') received.socket.destroy();
            request.destroy();

            if (request.closed) closed();

            return Effect.sync(() => request.removeListener('close', closed));
          }).pipe(Effect.interruptible, Effect.timeout(100));
        }),
      ],
    );
  });
};

/** Destroys a transferred response and bounds the wait for confirmed Node close. */
const closePinnedResponse = (response: IncomingMessage) =>
  Effect.callback<void>((resume) => {
    if (response.closed) {
      resume(Effect.void);

      return;
    }

    const closed = (): void => resume(Effect.void);
    response.once('close', closed);
    response.destroy();

    if (response.closed) closed();

    return Effect.sync(() => response.removeListener('close', closed));
  }).pipe(Effect.interruptible, Effect.timeout(100));

/**
 * Releases a response whose result is already final. Discards what is left of the body so Node can
 * return the socket to its keep-alive pool, and destroys it as `closePinnedResponse` does when the
 * body has not ended within the bounds. Succeeds with whether the body ended.
 */
const releasePinnedResponse = (
  response: IncomingMessage,
  { drainMs, drainBytes }: { drainMs: number; drainBytes: number },
) =>
  Effect.callback<void>((resume) => {
    if (response.readableEnded || response.destroyed) {
      resume(Effect.void);

      return;
    }

    let discarded = 0;

    // Settling is not interruption, so the listeners come off here as well as in the finalizer.
    const done = (): void => {
      detach();
      resume(Effect.void);
    };

    // `read()` works beside the transport's async iterator, which keeps the stream paused.
    const discard = (): void => {
      let chunk: Buffer | null;

      // SAFETY: IncomingMessage has no text encoding, so `read` returns Buffers or null.
      while ((chunk = response.read() as Buffer | null) !== null) {
        discarded += chunk.byteLength;

        // A complete message is already in memory, so only an open body is bounded.
        if (!response.complete && discarded > drainBytes) {
          done();

          return;
        }
      }
    };

    const detach = (): void => {
      response.removeListener('readable', discard);
      response.removeListener('end', done);
      response.removeListener('close', done);
    };

    // Node's own `end` listener, added earlier, is what hands the socket back to the pool.
    response.once('end', done);
    response.once('close', done);
    response.on('readable', discard);
    discard();

    return Effect.sync(detach);
  }).pipe(
    Effect.interruptible,
    Effect.timeout(drainMs),
    Effect.ignore,
    Effect.andThen(
      Effect.suspend(() => {
        // Read before the destroy below, which leaves the socket of an ended response alone.
        const ended = response.readableEnded;

        return closePinnedResponse(response).pipe(Effect.as(ended));
      }),
    ),
  );

export { closePinnedResponse, openPinnedRequest, releasePinnedResponse, type PinnedResponse };
