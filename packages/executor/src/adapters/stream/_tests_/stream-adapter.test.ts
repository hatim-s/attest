import * as Effect from 'effect/Effect';
import { AgentInvocationError } from '../../../errors.js';
// EFFECT-ROOT: owned stream fixture execution.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

import {
  AGENT_PROTOCOL,
  AGENT_RESOURCE_SCHEMA_ID,
  type AgentRequest,
  type StreamFormat,
} from '@attest/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import {
  startLoopbackServer,
  type LoopbackServer,
} from '../../../_tests_/support/loopback-server.js';
import { createFetchHttpTransports } from '../../http/fetch-transports.js';
import { openNodeStream } from '../node-stream-request.js';
import { invokeStreamingAgent, type StreamAgentResource } from '../stream-adapter.js';
import { makeStreamReader } from '../stream-reader.js';
import type { StreamHttpTransport } from '../stream-transport.js';

const servers: LoopbackServer[] = [];

const listen = async (
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> => {
  const server = await startLoopbackServer(handler);
  servers.push(server);

  return server.url;
};

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const request: AgentRequest = {
  protocol: AGENT_PROTOCOL,
  run_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  case_id: 'stream',
  input: { prompt: 'ping' },
};

type CustomStreamAgent = StreamAgentResource & {
  transport: Extract<StreamAgentResource['transport'], { format: 'custom' }>;
};

const agent = (
  origin: string,
  framing: 'sse' | 'jsonl',
  overrides: Partial<CustomStreamAgent> = {},
): CustomStreamAgent => ({
  schema: AGENT_RESOURCE_SCHEMA_ID,
  id: 'stream',
  name: 'Stream',
  transport: {
    kind: 'stream',
    lifecycle: 'external',
    format: 'custom',
    framing,
    request: { method: 'POST', url: `${origin}/stream`, body: '{{request}}' },
    terminal_pointer: '/type',
    terminal_values: ['result'],
    result_pointer: '/output',
  },
  timeouts: { attempt_ms: 2_000, idle_ms: 500 },
  ...overrides,
});

describe('HTTP streaming adapter', () => {
  it('keeps the terminal response when releasing the body fails', async () => {
    const result = await Effect.runPromise(
      invokeStreamingAgent(agent('http://127.0.0.1:1', 'jsonl'), request, {
        requestStream: () =>
          Effect.succeed({
            status: 200,
            headers: {},
            read: Effect.succeed({
              done: false,
              value: new TextEncoder().encode('{"type":"result","output":"done"}\n'),
            }),
            close: Effect.fail(new AgentInvocationError('network', 'Release unconfirmed.')),
          }),
      }),
    );

    const warning = { code: 'transport_cleanup_unconfirmed' };

    expect(result).toMatchObject({
      status: 'ok',
      raw: { output: 'done' },
      warnings: [warning],
      attempts: [{ status: 'ok', warnings: [warning] }],
    });
  });

  it.each([
    {
      name: 'the documented stream',
      pointer: '/delta',
      terminalPointer: '/type',
      terminalValue: 'result',
      resultPointer: '/output',
      events: [
        { type: 'delta', delta: 'hel' },
        { type: 'result', output: 'hello' },
      ],
    },
    {
      name: 'AI SDK UI',
      pointer: '/delta',
      terminalPointer: '/type',
      terminalValue: 'finish',
      events: [
        { type: 'start' },
        { type: 'text-start', id: 'text' },
        { type: 'text-delta', id: 'text', delta: 'hel' },
        { type: 'text-delta', id: 'text', delta: 'lo' },
        { type: 'text-end', id: 'text' },
        { type: 'finish' },
      ],
    },
    {
      name: 'OpenAI chat',
      pointer: '/choices/0/delta/content',
      terminalPointer: '/choices/0/finish_reason',
      terminalValue: 'stop',
      events: [
        { choices: [{ delta: { role: 'assistant', content: null }, finish_reason: null }] },
        { choices: [{ delta: { content: 'hel' }, finish_reason: null }] },
        { choices: [{ delta: { content: 'lo' }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ],
    },
    {
      name: 'Anthropic messages',
      pointer: '/delta/text',
      terminalPointer: '/type',
      terminalValue: 'message_stop',
      events: [
        { type: 'message_start' },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hel' } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } },
        { type: 'message_stop' },
      ],
    },
  ])('extracts text from $name with missing or null deltas', async (fixture) => {
    const origin = await listen((_request, response) => {
      response.setHeader('content-type', 'text/event-stream');
      response.end(
        fixture.events
          .map((event) => `event: message\ndata: ${JSON.stringify(event)}\n\n`)
          .join(''),
      );
    });

    const configured = agent(origin, 'sse');

    const result = await Effect.runPromise(
      invokeStreamingAgent(
        {
          ...configured,
          transport: {
            ...configured.transport,
            terminal_pointer: fixture.terminalPointer,
            terminal_values: [fixture.terminalValue],
            result_pointer: fixture.resultPointer ?? '/missing',
            incremental_output_pointer: fixture.pointer,
            incremental_output_mode: 'text',
          },
        },
        request,
      ),
    );

    expect(result).toMatchObject({ status: 'ok', report: { value: { output: 'hello' } } });
  });

  it('names the pointer and type when a text delta is numeric', async () => {
    const origin = await listen((_request, response) => {
      response.setHeader('content-type', 'text/event-stream');
      response.end('data: {"type":"result","delta":42}\n\n');
    });

    const configured = agent(origin, 'sse');

    const result = await Effect.runPromise(
      invokeStreamingAgent(
        {
          ...configured,
          transport: {
            ...configured.transport,
            incremental_output_pointer: '/delta',
            incremental_output_mode: 'text',
          },
        },
        request,
      ),
    );

    if (result.status !== 'invocation_error') throw new Error('Expected an invalid delta error');

    expect(result.error.code).toBe('invalid_envelope');
    expect(result.error.message).toMatch(/\/delta.*number/);
  });

  it('does not replay a reset after successful headers before the first event', async () => {
    let calls = 0;

    const origin = await listen((_request, response) => {
      calls += 1;
      response.writeHead(200, { 'content-type': 'application/x-ndjson' });
      response.flushHeaders();

      if (calls === 1) setTimeout(() => response.destroy(), 20);
      else response.end('{"type":"result","output":"done"}\n');
    });

    const result = await Effect.runPromise(
      invokeStreamingAgent(
        agent(origin, 'jsonl', { retry: { retries: 1, backoff: { kind: 'none' } } }),
        request,
      ),
    );

    expect(calls).toBe(1);
    expect(result).toMatchObject({
      status: 'invocation_error',
      error: { code: 'network', applicationStarted: true },
    });
    expect(result.attempts).toHaveLength(1);
  });

  it('extracts terminal SSE after heartbeats and accumulates explicit text chunks', async () => {
    const origin = await listen((_request, response) => {
      response.setHeader('content-type', 'text/event-stream');
      response.write(': heartbeat\n\n');
      response.write('data: {"type":"delta","chunk":"hel"}\n\n');
      response.end('data: {"type":"result","chunk":"lo","token":"stream-secret"}\n\n');
    });

    let configured = agent(origin, 'sse');
    configured = {
      ...configured,
      transport: { ...configured.transport, incremental_output_pointer: '/chunk' },
    };
    configured = {
      ...configured,
      transport: { ...configured.transport, incremental_output_mode: 'text' },
    };
    configured = {
      ...configured,
      transport: { ...configured.transport, result_pointer: '/missing' },
    };
    configured = { ...configured, redaction: { event_pointers: ['/token'] } };
    const result = await Effect.runPromise(invokeStreamingAgent(configured, request));
    expect(result.status).toBe('ok');

    if (result.status === 'ok' && result.report?.ok && 'output' in result.report.value) {
      expect(result.report.value.output).toBe('hello');
    }

    expect(result.rawExcerpt?.text).not.toContain('stream-secret');
    expect(result.rawExcerpt?.text).toContain('[REDACTED]');
  });

  it('extracts JSONL terminal results and rejects clean nonterminal close', async () => {
    const origin = await listen((requestMessage, response) => {
      response.setHeader('content-type', 'application/x-ndjson');
      response.end(
        requestMessage.url?.includes('missing')
          ? '{"type":"delta"}\n'
          : '{"type":"result","output":{"ok":true}}\n',
      );
    });

    const completed = await Effect.runPromise(
      invokeStreamingAgent(agent(origin, 'jsonl'), request),
    );

    expect(completed.status).toBe('ok');
    let missing = agent(origin, 'jsonl');
    missing = {
      ...missing,
      transport: {
        ...missing.transport,
        request: { ...missing.transport.request, url: `${origin}/missing` },
      },
    };
    const failed = await Effect.runPromise(invokeStreamingAgent(missing, request));
    expect(failed.status).toBe('invocation_error');

    if (failed.status === 'invocation_error') expect(failed.error.code).toBe('invalid_envelope');
  });

  it('enforces line, event, aggregate, idle, and cancellation limits', async () => {
    const origin = await listen((_request, response) => {
      response.setHeader('content-type', 'application/x-ndjson');
      response.write('{"type":"delta","chunk":"0123456789"}\n');
    });

    const capped = agent(origin, 'jsonl', { limits: { event_bytes: 8 } });
    const capResult = await Effect.runPromise(invokeStreamingAgent(capped, request));
    expect(capResult.status).toBe('invocation_error');

    if (capResult.status === 'invocation_error')
      expect(capResult.error.code).toBe('output_cap_exceeded');

    const controller = new AbortController();

    const pending = Effect.runPromise(
      invokeStreamingAgent(agent(origin, 'jsonl'), request, {
        signal: controller.signal,
      }),
    );

    controller.abort();
    const cancelled = await pending;
    expect(cancelled.status).toBe('invocation_error');

    if (cancelled.status === 'invocation_error') expect(cancelled.error.code).toBe('cancelled');
  });

  it('does not replay uncertain dispatch or work that delivered an application event', async () => {
    let calls = 0;

    const origin = await listen((_request, response) => {
      calls += 1;
      response.setHeader('content-type', 'application/x-ndjson');

      if (calls === 1) {
        response.destroy();

        return;
      }

      response.end('{"type":"result","output":"done"}\n');
    });

    const configured = agent(origin, 'jsonl', {
      retry: { retries: 1, backoff: { kind: 'none' } },
    });

    const uncertain = await Effect.runPromise(invokeStreamingAgent(configured, request));

    expect(uncertain).toMatchObject({
      status: 'invocation_error',
      error: { code: 'network', applicationStarted: true },
    });
    expect(uncertain.attempts).toHaveLength(1);
    expect(calls).toBe(1);

    calls = 0;

    const startedOrigin = await listen((_request, response) => {
      calls += 1;
      response.setHeader('content-type', 'application/x-ndjson');
      response.write('{"type":"delta"}\n');
      setImmediate(() => response.destroy());
    });

    const started = agent(startedOrigin, 'jsonl', {
      retry: { retries: 1, backoff: { kind: 'none' } },
    });

    expect((await Effect.runPromise(invokeStreamingAgent(started, request))).status).toBe(
      'invocation_error',
    );
    expect(calls).toBe(1);
  });

  it.each(['sse', 'jsonl'] as const)(
    'preserves split multibyte UTF-8 for %s framing and rejects malformed bytes',
    async (framing) => {
      const terminal =
        framing === 'sse'
          ? 'data: {"type":"result","output":"💥"}\n\n'
          : '{"type":"result","output":"💥"}\n';

      const bytes = Buffer.from(terminal, 'utf8');
      const split = bytes.indexOf(Buffer.from('💥', 'utf8')) + 2;

      const origin = await listen((_request, response) => {
        response.setHeader(
          'content-type',
          framing === 'sse' ? 'text/event-stream' : 'application/x-ndjson',
        );
        response.write(bytes.subarray(0, split));
        setImmediate(() => response.end(bytes.subarray(split)));
      });

      const result = await Effect.runPromise(invokeStreamingAgent(agent(origin, framing), request));
      expect(result.status).toBe('ok');

      if (result.status === 'ok' && result.report?.ok && 'output' in result.report.value) {
        expect(result.report.value.output).toBe('💥');
      }

      const malformedOrigin = await listen((_request, response) => {
        response.setHeader('content-type', 'application/x-ndjson');
        response.end(
          Buffer.concat([
            Buffer.from('{"type":"result","output":"', 'utf8'),
            Buffer.from([0xc3, 0x28]),
            Buffer.from('"}\n', 'utf8'),
          ]),
        );
      });

      const malformed = await Effect.runPromise(
        invokeStreamingAgent(agent(malformedOrigin, 'jsonl'), request),
      );

      expect(malformed.status).toBe('invocation_error');

      if (malformed.status === 'invocation_error') {
        expect(malformed.error.code).toBe('invalid_envelope');
      }
    },
  );

  it('gives each retry a fresh attempt deadline under a separate run deadline', async () => {
    let calls = 0;

    const origin = await listen((_request, response) => {
      calls += 1;
      const attempt = calls;
      setTimeout(() => {
        response.statusCode = attempt === 1 ? 500 : 200;
        response.setHeader('content-type', 'application/x-ndjson');
        response.end(attempt === 1 ? '{"error":"retry"}\n' : '{"type":"result","output":"done"}\n');
      }, 450);
    });

    const configured = agent(origin, 'jsonl', {
      retry: { retries: 1, backoff: { kind: 'none' } },
      timeouts: { attempt_ms: 750, idle_ms: 750, run_ms: 3_000 },
    });

    const result = await Effect.runPromise(invokeStreamingAgent(configured, request));
    expect(result.status).toBe('ok');
    expect(result.attempts).toHaveLength(2);
    expect(calls).toBe(2);
  });

  it('honors bounded Retry-After for 429 and rejects an unbounded 429 retry', async () => {
    let calls = 0;

    const origin = await listen((_request, response) => {
      calls += 1;

      if (calls === 1) {
        response.statusCode = 429;
        response.setHeader('retry-after', '0');
        response.end();

        return;
      }

      response.setHeader('content-type', 'application/x-ndjson');
      response.end('{"type":"result","output":"after-wait"}\n');
    });

    // A long authored backoff proves the zero-second Retry-After replaced it.
    const configured = agent(origin, 'jsonl', {
      retry: { retries: 1, backoff: { kind: 'fixed', delay_ms: 60_000 } },
      timeouts: { attempt_ms: 2_000, idle_ms: 500, run_ms: 3_000 },
    });

    const started = Date.now();
    expect((await Effect.runPromise(invokeStreamingAgent(configured, request))).status).toBe('ok');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(calls).toBe(2);

    let unboundedCalls = 0;

    const unboundedOrigin = await listen((_request, response) => {
      unboundedCalls += 1;
      response.statusCode = 429;
      response.end();
    });

    const unbounded = agent(unboundedOrigin, 'jsonl', {
      retry: { retries: 1, backoff: { kind: 'none' } },
    });

    expect((await Effect.runPromise(invokeStreamingAgent(unbounded, request))).status).toBe(
      'invocation_error',
    );
    expect(unboundedCalls).toBe(1);
  });
});

const transports: { transport: string; requestStream: StreamHttpTransport }[] = [
  { transport: 'node', requestStream: openNodeStream },
  { transport: 'fetch', requestStream: createFetchHttpTransports(fetch).requestStream },
];

/** A connection is only reusable when the response behind a final result is read to its end. */
describe.each(transports)('connection release over $transport', ({ requestStream }) => {
  const invoke = async (origin: string) =>
    Effect.runPromise(invokeStreamingAgent(agent(origin, 'jsonl'), request, { requestStream }));

  /** Starts a server that reports every TCP connection it accepts. */
  const serve = async (afterTerminal: (response: ServerResponse) => void) => {
    const connections: Socket[] = [];

    const origin = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/x-ndjson' });
      response.write('{"type":"result","output":"done"}\n');
      // A later turn keeps the body unfinished when the client reads the terminal event.
      setImmediate(() => afterTerminal(response));
    });

    servers.at(-1)?.server.on('connection', (socket) => connections.push(socket));

    return { origin, connections };
  };

  it('reuses one connection when the body ends right after the terminal event', async () => {
    const { origin, connections } = await serve((response) => response.end('{"type":"late"}\n'));

    for (let index = 0; index < 6; index += 1) {
      const result = await invoke(origin);

      expect(result.status).toBe('ok');
      expect(result.rawExcerpt?.text).not.toContain('late');
    }

    // Fetch may start the next call before the last socket is idle, so its pool can hold two.
    expect(connections.length).toBeLessThanOrEqual(2);
  });

  /** Reports what each release that was allowed to wait for the rest of a body found. */
  const observingDrains =
    (onDrained: (ended: boolean) => void): StreamHttpTransport =>
    (...input) =>
      requestStream(...input).pipe(
        Effect.map((response) => ({
          ...response,
          finish: response.finish?.pipe(Effect.tap((ended) => Effect.sync(() => onDrained(ended)))),
        })),
      );

  it('drops the connection when the open body stalls', async () => {
    const { origin, connections } = await serve((response) => response.write('x'));

    const result = await invoke(origin);

    expect(result).toMatchObject({ status: 'ok', raw: { output: 'done' } });
    expect(result.rawExcerpt?.text).not.toContain('x');
    const [socket] = connections;

    if (socket === undefined) throw new Error('Expected an accepted connection.');

    if (!socket.destroyed) await new Promise((resolve) => socket.once('close', resolve));
  });

  it('gives up on a tail over the byte bound even though the body ends', async () => {
    const { origin } = await serve((response) => response.end('x'.repeat(1024 * 1024)));
    const drained: boolean[] = [];

    const result = await Effect.runPromise(
      invokeStreamingAgent(agent(origin, 'jsonl'), request, {
        requestStream: observingDrains((ended) => drained.push(ended)),
      }),
    );

    expect(result.status).toBe('ok');
    expect(drained).toEqual([false]);
  });

  it('keeps a final result when the connection drops before the body ends', async () => {
    const { origin } = await serve((response) => {
      // Late enough that the client is already waiting for the rest of the body.
      setTimeout(() => response.socket?.destroy(), 5);
    });

    const result = await invoke(origin);

    expect(result).toMatchObject({ status: 'ok', raw: { output: 'done' } });
  });

  it('stops draining an origin after two unfinished bodies in a row', async () => {
    let drains = 0;

    const counted = observingDrains(() => {
      drains += 1;
    });

    // One miss, a prompt end that clears it, two misses, then prompt ends that must not restart.
    const stalls = [true, false, true, true, false, false];
    let calls = 0;

    const origin = await listen((_request, response) => {
      const terminal = '{"type":"result","output":"done"}\n';
      response.writeHead(200, { 'content-type': 'application/x-ndjson' });

      // Ending in the same write leaves nothing to wait for, whatever the machine is doing.
      if (stalls[calls++] === true) response.write(terminal);
      else response.end(terminal);
    });

    const drainsAfterEach: number[] = [];

    for (let index = 0; index < stalls.length; index += 1) {
      const result = await Effect.runPromise(
        invokeStreamingAgent(agent(origin, 'jsonl'), request, { requestStream: counted }),
      );

      expect(result.status).toBe('ok');
      drainsAfterEach.push(drains);
    }

    expect(drainsAfterEach).toEqual([1, 2, 3, 4, 4, 4]);
  });
});

/** Foreign reads can outlive observation, so release must join the accepted Promise. */
describe('accepted stream reads', () => {
  it('joins a late read after its observer times out without invoking it again', async () => {
    let calls = 0;
    let settled = false;

    const owner = makeStreamReader(() => {
      calls += 1;

      return new Promise<IteratorResult<Uint8Array>>((resolve) => {
        setTimeout(() => {
          settled = true;
          resolve({ done: true, value: undefined });
        }, 30);
      });
    });

    const observed = await Effect.runPromise(Effect.result(owner.read.pipe(Effect.timeout(5))));

    expect(observed._tag).toBe('Failure');
    await Effect.runPromise(owner.awaitRead);
    expect(settled).toBe(true);
    expect(calls).toBe(1);
  });

  it('reports an unjoined foreign read as cleanup uncertainty', async () => {
    const owner = makeStreamReader(() => new Promise<IteratorResult<Uint8Array>>(() => {}));

    await Effect.runPromise(Effect.result(owner.read.pipe(Effect.timeout(5))));
    const joined = await Effect.runPromise(Effect.result(owner.awaitRead));

    expect(joined._tag).toBe('Failure');
  });

  it('leaves no part of a secret when a rejected body stops before its end', async () => {
    const origin = await listen((_request, response) => {
      response.statusCode = 400;
      response.write('rejected credential FAKE-stream-');
    });

    const result = await Effect.runPromise(
      invokeStreamingAgent(agent(origin, 'sse'), request, { secrets: ['FAKE-stream-secret-1'] }),
    );

    expect(result.rawExcerpt).toEqual({ text: 'rejected credential ', truncated: true });
  });

  it('treats rejected read settlement as joined while preserving its primary read failure', async () => {
    const owner = makeStreamReader(() => Promise.reject(new Error('foreign read rejection')));
    const observed = await Effect.runPromise(Effect.result(owner.read));

    expect(observed._tag).toBe('Failure');

    if (observed._tag === 'Failure')
      expect(observed.failure.message).toBe('Streaming body failed.');
    await Effect.runPromise(owner.awaitRead);
  });
});

const chatFixtures: Record<StreamFormat, string> = {
  'openai-chat': [
    'data: {"choices":[],"usage":{"completion_tokens":2}}',
    'data: {"choices":[{"index":0,"delta":{"content":"hello "},"finish_reason":null}]}',
    'data: {"choices":[{"index":0,"delta":{"content":"there"},"finish_reason":null}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    'data: [DONE]',
  ].join('\n\n'),
  'ai-sdk-ui': [
    'data: {"type":"start","messageId":"test"}',
    'data: {"type":"text-delta","id":"text","delta":"hello "}',
    'data: {"type":"text-delta","id":"text","delta":"there"}',
    'data: {"type":"finish","finishReason":"stop"}',
    'data: [DONE]',
  ].join('\n\n'),
  'anthropic-messages': [
    'event: ping\ndata: {"type":"ping"}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello "}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"there"}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
  ].join('\n\n'),
};

const invokeChat = (format: StreamFormat, fixture: string, pointers?: readonly string[]) =>
  invokeStreamingAgent(
    {
      schema: AGENT_RESOURCE_SCHEMA_ID,
      id: 'chat',
      name: 'Chat',
      redaction: pointers === undefined ? undefined : { event_pointers: pointers },
      transport: {
        kind: 'stream',
        lifecycle: 'external',
        format,
        request: { url: 'https://example.test/chat', method: 'POST' },
      },
    },
    {
      protocol: AGENT_PROTOCOL,
      run_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      case_id: 'chat',
      input: 'hello',
    },
    createFetchHttpTransports(() =>
      Promise.resolve(
        new Response(`${fixture}\n\n`, { headers: { 'content-type': 'text/event-stream' } }),
      ),
    ),
  );

it.each(['openai-chat', 'ai-sdk-ui', 'anthropic-messages'] as const)(
  'joins the %s event sequence',
  async (format) => {
    expect(await Effect.runPromise(invokeChat(format, chatFixtures[format]))).toMatchObject({
      status: 'ok',
      raw: { output: 'hello there' },
    });
  },
);

it('follows OpenAI choice zero even when a different choice ends first', async () => {
  const events = [
    {
      choices: [
        { index: 1, delta: { content: 'wrong' }, finish_reason: 'stop' },
        { index: 0, delta: { content: 'correct' }, finish_reason: null },
      ],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ];

  const fixture = events.map((event) => `data: ${JSON.stringify(event)}`).join('\n\n');
  const result = await Effect.runPromise(invokeChat('openai-chat', fixture));

  expect(result).toMatchObject({ status: 'ok', raw: { output: 'correct' } });
});

it.each([
  {
    format: 'openai-chat' as const,
    finish: '{"choices":[{"index":0,"finish_reason":"content_filter"}]}',
    code: 'content_filter',
  },
  {
    format: 'ai-sdk-ui' as const,
    finish: '{"type":"finish","finishReason":"error"}',
    code: 'error',
  },
  {
    format: 'ai-sdk-ui' as const,
    finish: '{"type":"finish","finishReason":"content-filter"}',
    code: 'content-filter',
  },
  {
    format: 'ai-sdk-ui' as const,
    finish: '{"type":"abort","reason":"user cancelled"}',
    code: 'abort',
  },
  {
    format: 'anthropic-messages' as const,
    finish:
      '{"type":"message_delta","delta":{"stop_reason":"refusal"}}\n\ndata: {"type":"message_stop"}',
    code: 'refusal',
  },
])('returns $code as a provider agent error', async ({ format, finish, code }) => {
  const result = await Effect.runPromise(invokeChat(format, `data: ${finish}`));

  expect(result).toMatchObject({ status: 'ok', raw: { error: { code } } });

  if (code === 'abort') expect(JSON.stringify(result)).toContain('user cancelled');
});

it.each([
  { format: 'openai-chat' as const, finish: '{"choices":[{"index":0,"finish_reason":"length"}]}' },
  { format: 'ai-sdk-ui' as const, finish: '{"type":"finish","finishReason":"length"}' },
  {
    format: 'anthropic-messages' as const,
    finish:
      '{"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\ndata: {"type":"message_stop"}',
  },
])('keeps truncated $format output with a warning', async ({ format, finish }) => {
  const result = await Effect.runPromise(invokeChat(format, `data: ${finish}`));

  expect(result).toMatchObject({ status: 'ok', warnings: [{ code: 'output_truncated' }] });
});

it('omits partial output from EOF messages when event redaction is configured', async () => {
  const result = await Effect.runPromise(
    invokeChat('ai-sdk-ui', 'data: {"type":"text-delta","delta":"private event text"}', ['/delta']),
  );

  expect(result.status).toBe('invocation_error');
  expect(JSON.stringify(result)).not.toContain('private event text');
});

it('reports a provider error and the partial answer on an incomplete stream', async () => {
  expect(
    await Effect.runPromise(
      invokeChat('ai-sdk-ui', 'data: {"type":"error","errorText":"unavailable"}'),
    ),
  ).toMatchObject({ status: 'ok', raw: { error: { message: 'unavailable' } } });
  expect(
    await Effect.runPromise(
      invokeChat(
        'anthropic-messages',
        chatFixtures['anthropic-messages'].split('\n\nevent: message_stop')[0]!,
      ),
    ),
  ).toMatchObject({
    status: 'invocation_error',
    error: {
      message: 'Streaming response closed without a terminal result. Text so far: "hello there"',
    },
  });
});
