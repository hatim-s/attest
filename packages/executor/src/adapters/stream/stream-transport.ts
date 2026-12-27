import * as Effect from 'effect/Effect';
import { tryOwned, type ContractWarning } from '@tasdiq/contracts';
import { observeBodyRead, withHttpCleanup } from '../http/http-effects.js';
import type { JsonValue } from '@tasdiq/contracts';
import type { AgentResponseCandidate } from '../../internal/agent-response-candidate.js';
import { parseJson } from '../../internal/json-value.js';
import { AgentInvocationError, abortedError } from '../../errors.js';
import { LineSplitter } from '../../internal/line-splitter.js';
import { RAW_EXCERPT_CHARACTERS, createRawExcerpt } from '../../internal/raw-excerpt.js';
import type { MaterializedHttpRequest } from '../http/request-template.js';
import { createResponseBodyCollector } from '../http/response-body-evidence.js';
import { parseRetryAfter } from '../http/retry-after.js';
import { redactCutText } from '../../internal/redaction.js';
import { SseParser, type StreamEvent } from './sse-parser.js';
import { streamDrainMemo } from './stream-drain.js';
import type { StreamAgentResource, StreamInvokeOptions } from './stream-adapter.js';
import { StreamEvidence, capError, createStreamCaps } from './stream-evidence.js';
import { createTerminalExtractor, type TerminalExtractor } from './stream-terminal.js';

/** A response whose lifetime and network policy belong to the host transport. */
type StreamHttpResponse = {
  status: number;
  headers: Record<string, string>;
  /** Reads one chunk. The owner must close even after EOF, failure or interruption. */
  read: Effect.Effect<IteratorResult<Uint8Array>, AgentInvocationError>;
  /** Completes only after confirmed release, or fails with retained cleanup evidence. */
  close: Effect.Effect<void, unknown>;
  /**
   * Replaces `close` once the terminal result is final, so a transport may spend a bounded moment
   * keeping the connection reusable. It must release as strictly as `close` does, and succeeds with
   * whether the body ended in time.
   */
  finish?: Effect.Effect<boolean, unknown>;
};

/** Opens a guarded HTTP stream without changing Tasdiq framing or terminal extraction. */
type StreamHttpTransport = (
  agent: StreamAgentResource,
  request: MaterializedHttpRequest,
  signal: AbortSignal,
  options: StreamInvokeOptions,
) => Effect.Effect<StreamHttpResponse, AgentInvocationError>;

type ConsumedStream = {
  response: AgentResponseCandidate;
  evidence: string;
  cleanupUnconfirmed?: boolean;
  warnings: ContractWarning[];
};

type ConsumeOptions = {
  agent: StreamAgentResource;
  signal: AbortSignal;
  callerSignal: AbortSignal | undefined;
  secrets: readonly string[];
  extractTerminal: TerminalExtractor;
};

/** Parses one event payload; SSE and JSONL report bad JSON under their own framing name. */
const parseEventData = (source: string, framing: 'sse' | 'jsonl'): JsonValue => {
  try {
    return parseJson(source);
  } catch (error: unknown) {
    const message =
      framing === 'sse' ? 'SSE data is not valid JSON.' : 'JSONL stream contains non-JSON data.';

    throw new AgentInvocationError('invalid_envelope', message, { cause: error });
  }
};

/** Reads one HTTP stream with separate transport/application idle clocks and hard event caps. */
const consumeResponse = Effect.fn('stream.consume')(function* (
  response: StreamHttpResponse,
  options: ConsumeOptions,
) {
  const { agent, signal } = options;
  const framing = agent.transport.format !== 'custom' ? 'sse' : agent.transport.framing;
  const caps = createStreamCaps(agent);
  const evidence = new StreamEvidence(agent, caps, options.secrets);
  const sse = framing === 'sse' ? new SseParser() : undefined;
  const splitter = new LineSplitter(caps.eventBytes);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let totalBytes = 0;
  let transportAt = Date.now();
  let applicationAt = transportAt;

  /** Records one event and returns the terminal envelope once it arrives. */
  const acceptEvent = (event: StreamEvent): AgentResponseCandidate | undefined => {
    if (event.heartbeat) {
      evidence.recordHeartbeat(event.source);

      if (agent.transport.heartbeat_resets_application_idle === true) applicationAt = Date.now();

      return undefined;
    }

    if (options.extractTerminal.skip?.(event.source)) return undefined;
    const raw = parseEventData(event.source, framing);
    evidence.recordEvent(event.source, raw);
    applicationAt = Date.now();

    return options.extractTerminal.accept(raw, event.eventName);
  };

  const acceptLine = (line: string): AgentResponseCandidate | undefined => {
    if (sse === undefined) {
      if (line.trim().length === 0) return undefined;

      return acceptEvent({ heartbeat: false, source: line });
    }

    if (line === '' && sse.bufferedDataBytes > caps.eventBytes) {
      throw capError('Streaming response event exceeds its event byte cap.');
    }

    const event = sse.push(line);

    return event === undefined ? undefined : acceptEvent(event);
  };

  /** Feeds split lines in order and stops at the first terminal event. */
  const acceptLines = (text: string, final: boolean): AgentResponseCandidate | undefined => {
    const split = final ? splitter.end() : splitter.push(text);

    for (const line of split.lines) {
      const terminal = acceptLine(line);

      if (terminal !== undefined) return terminal;
    }

    if (split.overflow) throw capError('Streaming response line exceeds its event byte cap.');

    return undefined;
  };

  const decode = (chunk?: Uint8Array): string => {
    try {
      return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true });
    } catch (error: unknown) {
      throw new AgentInvocationError('invalid_envelope', 'Streaming response is not valid UTF-8.', {
        cause: error,
      });
    }
  };

  const completed = (terminal: AgentResponseCandidate): ConsumedStream => {
    if (signal.aborted) throw abortedError(options.callerSignal, 'Streaming invocation');

    return {
      response: terminal,
      evidence: evidence.text,
      warnings:
        options.extractTerminal.truncated?.() === true
          ? [
              {
                code: 'output_truncated',
                path: '/output',
                message: 'The provider token limit cut the answer off.',
              },
            ]
          : [],
    };
  };

  /** Quotes the received answer. Event redaction cannot reach joined text, so it is left out then. */
  const textSoFar = (): string => {
    if ((agent.redaction?.event_pointers?.length ?? 0) > 0) return '';

    const { text } = redactCutText(
      { text: options.extractTerminal.partial(), cut: 'end' },
      options.secrets,
    );

    return text === ''
      ? ''
      : ` Text so far: ${JSON.stringify(text.slice(0, RAW_EXCERPT_CHARACTERS))}`;
  };

  const primary = Effect.gen(function* () {
    for (;;) {
      if (signal.aborted)
        return yield* Effect.fail(abortedError(options.callerSignal, 'Streaming invocation'));
      const now = Date.now();
      const transportRemaining = caps.idleMs - (now - transportAt);
      const applicationRemaining = caps.idleMs - (now - applicationAt);
      const applicationFirst = applicationRemaining <= transportRemaining;
      const remaining = Math.max(0, Math.min(transportRemaining, applicationRemaining));

      const item = yield* observeBodyRead(response.read, {
        signal,
        idleMs: remaining,
        idleMessage: applicationFirst
          ? 'Streaming application became idle.'
          : 'Streaming transport became idle.',
        onAbort: () => abortedError(options.callerSignal, 'Streaming invocation'),
      });

      if (signal.aborted)
        return yield* Effect.fail(abortedError(options.callerSignal, 'Streaming invocation'));

      if (item.done) break;
      transportAt = Date.now();
      const chunk = item.value;
      totalBytes += chunk.byteLength;

      if (totalBytes > caps.totalBytes)
        return yield* Effect.fail(
          capError('Streaming response exceeds its aggregate evidence cap.'),
        );

      const terminal = yield* tryOwned(AgentInvocationError, () =>
        acceptLines(decode(chunk), false),
      );

      if (terminal !== undefined)
        return yield* tryOwned(AgentInvocationError, () => completed(terminal));
    }

    const terminal = yield* tryOwned(
      AgentInvocationError,
      () => acceptLines(decode(), false) ?? acceptLines('', true),
    );

    if (terminal !== undefined)
      return yield* tryOwned(AgentInvocationError, () => completed(terminal));

    return yield* Effect.fail(
      new AgentInvocationError(
        'invalid_envelope',
        `Streaming response closed without a terminal result.${textSoFar()}`,
      ),
    );
  });

  return yield* primary.pipe(
    Effect.mapError(
      (failure) =>
        new AgentInvocationError(
          failure.code,
          failure.code === 'network' ? `${failure.message}${textSoFar()}` : failure.message,
          {
            cause: failure,
            // A read failure cannot establish that dispatch did not reach the peer.
            applicationStarted: true,
            rawExcerpt: createRawExcerpt(evidence.text),
          },
        ),
    ),
  );
});

const contentType = (response: StreamHttpResponse): string | undefined =>
  String(response.headers['content-type'] ?? '')
    .split(';', 1)[0]
    ?.trim()
    .toLowerCase();

/** Samples a rejected HTTP response without waiting for a broken stream to finish. */
const rejectedBodyExcerpt = Effect.fn('stream.rejectedBodyExcerpt')(function* (
  response: StreamHttpResponse,
  agent: StreamAgentResource,
  secrets: readonly string[],
) {
  const cap = Math.min(
    agent.limits?.response_bytes ?? RAW_EXCERPT_CHARACTERS,
    RAW_EXCERPT_CHARACTERS,
  );

  const collector = createResponseBodyCollector(cap, secrets);

  const sample = Effect.gen(function* () {
    for (;;) {
      const next = yield* response.read;

      if (next.done) return undefined;

      const truncated = collector.append(next.value);

      if (truncated !== undefined) return truncated;
    }
  });

  const observed = yield* Effect.result(sample.pipe(Effect.timeout(300)));

  if (observed._tag === 'Failure') return collector.interrupted();

  return observed.success ?? collector.excerpt(collector.finish().toString('utf8'));
});

/** Performs one DNS-pinned stream request and returns only after terminal extraction. */
const streamOnce = Effect.fn('stream.once')(function* (
  agent: StreamAgentResource,
  materialized: MaterializedHttpRequest,
  signal: AbortSignal,
  options: StreamInvokeOptions,
) {
  const open =
    options.requestStream ??
    (yield* Effect.promise(() => import('./node-stream-request.js'))).openNodeStream;

  // Parsed before the request opens, so nothing runs between the hand-over and its cleanup.
  const { origin } = new URL(materialized.url);

  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const response = yield* open(agent, materialized, signal, options).pipe(
        Effect.mapError((error) =>
          signal.aborted
            ? abortedError(options.signal, 'Streaming invocation', {
                cause: error,
                applicationStarted: error.applicationStarted,
                rawExcerpt: error.rawExcerpt,
              })
            : error,
        ),
      );

      const { status } = response;
      let completed: (ConsumedStream & { status: number }) | undefined;

      return yield* withHttpCleanup(
        restore(
          Effect.gen(function* () {
            if (status < 200 || status >= 300) {
              return yield* Effect.fail(
                new AgentInvocationError(
                  'http_status',
                  `Streaming HTTP returned status ${status}.`,
                  {
                    httpStatus: status,
                    rawExcerpt: yield* rejectedBodyExcerpt(response, agent, options.secrets ?? []),
                    retryAfterMs: parseRetryAfter(response.headers['retry-after']),
                  },
                ),
              );
            }

            if (
              (agent.transport.format !== 'custom' || agent.transport.framing === 'sse') &&
              contentType(response) !== 'text/event-stream'
            ) {
              return yield* Effect.fail(
                new AgentInvocationError(
                  'invalid_envelope',
                  `The endpoint answered with ${JSON.stringify(redactCutText({ text: contentType(response) ?? 'no content type', cut: undefined }, options.secrets ?? []).text)}. Expected text/event-stream. Add "stream": true to --body if the API requires it, or use tasdiq agent import <file> --type curl for a non-streaming endpoint.`,
                  {
                    httpStatus: status,
                    applicationStarted: true,
                    rawExcerpt: yield* rejectedBodyExcerpt(response, agent, options.secrets ?? []),
                  },
                ),
              );
            }

            const consumed = yield* consumeResponse(response, {
              agent,
              signal,
              callerSignal: options.signal,
              secrets: options.secrets ?? [],
              extractTerminal: createTerminalExtractor(agent),
            });

            completed = { ...consumed, status };

            return completed;
          }),
        ),
        // Only a final result may drain, and only from an origin that has been ending its bodies.
        // Everything else drops the connection at once.
        [
          Effect.suspend(() => {
            if (
              completed === undefined ||
              signal.aborted ||
              response.finish === undefined ||
              !streamDrainMemo.allows(origin)
            )
              return response.close;

            return response.finish.pipe(
              Effect.tap((ended) => Effect.sync(() => streamDrainMemo.record(origin, ended))),
            );
          }),
        ],
      ).pipe(
        Effect.catch((error) =>
          completed === undefined
            ? Effect.fail(error)
            : Effect.succeed({ ...completed, cleanupUnconfirmed: true }),
        ),
      );
    }),
  );
});

export { streamOnce, type StreamHttpTransport, type StreamHttpResponse };
