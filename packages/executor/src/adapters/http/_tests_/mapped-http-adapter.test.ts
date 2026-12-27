import * as Effect from 'effect/Effect';
// EFFECT-ROOT: owned HTTP fixture execution.
import { parseJson } from '../../../internal/json-value.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  AGENT_PROTOCOL,
  AGENT_RESOURCE_SCHEMA_ID,
  type AgentRequest,
  type JsonValue,
} from '@tasdiq/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import {
  startLoopbackServer,
  type LoopbackServer,
} from '../../../_tests_/support/loopback-server.js';
import { invokeMappedHttpAgent, type HttpAgentResource } from '../mapped-http-adapter.js';

const servers: LoopbackServer[] = [];

const request: AgentRequest = {
  protocol: AGENT_PROTOCOL,
  run_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  case_id: 'mapped-http',
  input: { question: 'hello world' },
};

/** Starts a loopback fixture and returns its stable origin after the socket is listening. */
const startServer = async (
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ origin: string }> => {
  const server = await startLoopbackServer(handler);
  servers.push(server);

  return { origin: server.url };
};

const directAgent = (
  origin: string,
  overrides: Partial<HttpAgentResource> = {},
): HttpAgentResource => ({
  schema: AGENT_RESOURCE_SCHEMA_ID,
  id: 'mapped',
  name: 'Mapped',
  transport: {
    kind: 'http',
    lifecycle: 'external',
    response_mode: 'mapped',
    request: {
      url: `${origin}/invoke/{{input/question}}`,
      method: 'POST',
      headers: { 'x-input': '{{input/question}}' },
      query: { q: '{{input/question}}' },
      body: { prompt: '{{input/question}}' },
    },
    extraction: { result_pointer: '/data/result', error_pointer: '/error' },
  },
  ...overrides,
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('mapped HTTP adapter', () => {
  it('maps path, query, headers, body, and extraction without shell or string coercion ambiguity', async () => {
    let observed:
      | { body: JsonValue; header: string | string[] | undefined; url: string | undefined }
      | undefined;

    const fixture = await startServer((incoming, response) => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('end', () => {
        observed = {
          body: parseJson(Buffer.concat(chunks).toString('utf8')),
          header: incoming.headers['x-input'],
          url: incoming.url,
        };
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ data: { result: { answer: 42 } } }));
      });
    });

    const result = await Effect.runPromise(
      invokeMappedHttpAgent(directAgent(fixture.origin), request),
    );

    expect(result.status).toBe('ok');

    if (result.status !== 'ok') throw result.error;
    expect(result.report?.ok).toBe(true);

    if (result.report?.ok !== true) throw new Error('Expected a valid extracted response.');
    expect(result.report.value).toMatchObject({
      protocol: AGENT_PROTOCOL,
      output: { answer: 42 },
    });
    expect(observed).toEqual({
      body: { prompt: 'hello world' },
      header: 'hello world',
      url: '/invoke/hello%20world?q=hello+world',
    });
  });

  it('names the authored slot when a request pointer has no value', async () => {
    const result = await Effect.runPromise(
      invokeMappedHttpAgent(directAgent('http://127.0.0.1:1'), { ...request, input: {} }),
    );

    expect(result).toMatchObject({
      status: 'invocation_error',
      error: {
        code: 'input_mapping_failed',
        message: '{{input/question}} found nothing in the case input.',
      },
    });
  });

  it('warns about a top-level OTLP trace without an extraction pointer', async () => {
    const fixture = await startServer((_incoming, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: { result: 'answer' }, trace: { resourceSpans: [] } }));
    });

    const result = await Effect.runPromise(
      invokeMappedHttpAgent(directAgent(fixture.origin), request),
    );

    expect(result.status).toBe('ok');
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        code: 'invalid_trace',
        message: 'Dropped an OTLP trace. Expected an tasdiq.trace document.',
      }),
    );
  });

  it('caps hostile response bodies before parsing', async () => {
    const fixture = await startServer((_incoming, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: { result: 'x'.repeat(2_000) } }));
    });

    const result = await Effect.runPromise(
      invokeMappedHttpAgent(
        directAgent(fixture.origin, { limits: { response_bytes: 128 } }),
        request,
      ),
    );

    expect(result.status).toBe('invocation_error');

    if (result.status !== 'invocation_error') throw new Error('Expected cap error.');
    expect(result.error.code).toBe('output_cap_exceeded');
    expect(result.rawExcerpt?.truncated).toBe(true);
    expect(result.rawExcerpt?.sha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('maps a foreign error branch without retrying it as infrastructure failure', async () => {
    const fixture = await startServer((_incoming, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ error: { message: 'agent declined', code: 'DECLINED' } }));
    });

    const result = await Effect.runPromise(
      invokeMappedHttpAgent(directAgent(fixture.origin), request),
    );

    expect(result.status).toBe('ok');

    if (result.status !== 'ok' || result.report?.ok !== true) {
      throw new Error('Expected an extracted agent error.');
    }

    expect(result.report.value).toMatchObject({
      protocol: AGENT_PROTOCOL,
      error: { message: 'agent declined', code: 'DECLINED' },
    });
    expect(result.attempts).toHaveLength(1);
  });

  it('redacts secrets from extracted provider errors and traces before persistence', async () => {
    const secret = 'provider-secret';

    const fixture = await startServer((_incoming, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          error: { message: `declined ${secret}`, code: `CODE_${secret}` },
          trace: { schema: 'tasdiq.trace', trace_id: secret, spans: [] },
        }),
      );
    });

    let agent = directAgent(fixture.origin);

    if (agent.transport.kind !== 'http') throw new Error('Expected direct HTTP transport.');
    agent = {
      ...agent,
      transport: {
        ...agent.transport,
        extraction: { ...agent.transport.extraction, trace_pointer: '/trace' },
      },
    };

    const result = await Effect.runPromise(
      invokeMappedHttpAgent(agent, request, { secrets: [secret] }),
    );

    expect(result.status).toBe('ok');
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).toContain('[REDACTED]');
  });

  it.each([
    {
      submit: { other_id: '42' },
      poll: { state: 'pending' },
      pointer: '/job',
      code: 'invalid_envelope',
      text: 'other_id',
    },
    {
      submit: { job: '42' },
      poll: { state: 'pending' },
      pointer: '/status',
      code: 'invalid_envelope',
      text: 'pending',
    },
    {
      submit: { job: '42' },
      poll: { status: 'unrecognized' },
      pointer: '/status',
      code: 'timeout',
      text: 'unrecognized',
    },
  ])('keeps the body when polling fails at $pointer with $text', async (scenario) => {
    const { origin } = await startServer((incoming, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(incoming.url === '/submit' ? scenario.submit : scenario.poll));
    });

    const configured: HttpAgentResource = {
      ...directAgent(origin),
      timeouts: { attempt_ms: 400 },
      transport: {
        kind: 'polling',
        lifecycle: 'external',
        submit: { url: `${origin}/submit`, method: 'POST' },
        job_id_pointer: '/job',
        status_url_template: `${origin}/jobs/{{job_id}}`,
        status_pointer: '/status',
        success_values: ['done'],
        failure_values: ['failed'],
        minimum_interval_ms: 10,
        maximum_interval_ms: 50,
        extraction: { result_pointer: '/answer' },
      },
    };

    const result = await Effect.runPromise(invokeMappedHttpAgent(configured, request));

    if (result.status !== 'invocation_error') throw new Error('Expected a polling diagnostic.');

    expect(result.error.code).toBe(scenario.code);
    expect(result.error.message).toContain(scenario.pointer);
    expect(result.diagnostics.httpStatus).toBe(200);
    expect(result.rawExcerpt?.text).toContain(scenario.text);
  });

  it('retries an idempotent submission, keeps one key, and polls with bounded Retry-After', async () => {
    let submissions = 0;
    let polls = 0;
    const keys: string[] = [];

    const fixture = await startServer((incoming, response) => {
      response.setHeader('content-type', 'application/json');

      if (incoming.url === '/submit') {
        submissions += 1;
        keys.push(String(incoming.headers['idempotency-key']));

        if (submissions === 1) {
          response.statusCode = 503;
          response.end();

          return;
        }

        response.end(JSON.stringify({ job: 'abc', status_url: '/jobs/abc' }));

        return;
      }

      polls += 1;
      response.setHeader('retry-after', '0');
      response.end(
        JSON.stringify(
          polls === 1 ? { status: 'running' } : { status: 'done', answer: 'terminal' },
        ),
      );
    });

    const agent: HttpAgentResource = {
      schema: AGENT_RESOURCE_SCHEMA_ID,
      id: 'poller',
      name: 'Poller',
      transport: {
        kind: 'polling',
        lifecycle: 'external',
        submit: { url: `${fixture.origin}/submit`, method: 'POST', body: { input: '{{input}}' } },
        idempotency_header: 'Idempotency-Key',
        job_id_pointer: '/job',
        status_url_pointer: '/status_url',
        status_pointer: '/status',
        success_values: ['done'],
        failure_values: ['failed'],
        extraction: { result_pointer: '/answer' },
        minimum_interval_ms: 1,
        maximum_interval_ms: 5,
      },
      retry: { retries: 1, backoff: { kind: 'none' } },
      timeouts: { attempt_ms: 2_000 },
    };

    const result = await Effect.runPromise(invokeMappedHttpAgent(agent, request));
    expect(result.status).toBe('ok');
    expect(result.attempts.map(({ status }) => status)).toEqual(['invocation_error', 'ok']);
    expect(submissions).toBe(2);
    expect(polls).toBe(2);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toHaveLength(64);
  });

  it('does not retry submission without an idempotency header', async () => {
    let submissions = 0;

    const fixture = await startServer((_incoming, response) => {
      submissions += 1;
      response.statusCode = 503;
      response.end();
    });

    const base = directAgent(fixture.origin);

    const agent = {
      ...base,
      retry: { retries: 3, backoff: { kind: 'none' as const } },
      transport: {
        kind: 'polling' as const,
        lifecycle: 'external' as const,
        submit: { url: `${fixture.origin}/submit`, method: 'POST' as const },
        job_id_pointer: '/job',
        status_url_template: `${fixture.origin}/jobs/{{job_id}}`,
        status_pointer: '/status',
        success_values: ['done'],
        failure_values: ['failed'],
        extraction: { result_pointer: '/answer' },
        minimum_interval_ms: 1,
        maximum_interval_ms: 5,
      },
    };

    const result = await Effect.runPromise(invokeMappedHttpAgent(agent, request));
    expect(result.status).toBe('invocation_error');
    expect(submissions).toBe(1);
  });

  it('rejects cross-origin status URLs and cancels a pending poll promptly', async () => {
    const second = await startServer((_incoming, response) => response.end('{}'));

    const first = await startServer((_incoming, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ job: 'abc', url: `${second.origin}/job` }));
    });

    const makeAgent = (statusPointer: boolean): HttpAgentResource => ({
      schema: AGENT_RESOURCE_SCHEMA_ID,
      id: 'poller',
      name: 'Poller',
      transport: {
        kind: 'polling',
        lifecycle: 'external',
        submit: { url: `${first.origin}/submit`, method: 'POST' },
        job_id_pointer: '/job',
        ...(statusPointer
          ? { status_url_pointer: '/url' }
          : { status_url_template: `${first.origin}/jobs/{{job_id}}` }),
        status_pointer: '/status',
        success_values: ['done'],
        failure_values: ['failed'],
        extraction: { result_pointer: '/answer' },
        minimum_interval_ms: 1_000,
        maximum_interval_ms: 1_000,
      },
    });

    const rejected = await Effect.runPromise(invokeMappedHttpAgent(makeAgent(true), request));
    expect(rejected.status).toBe('invocation_error');

    const timedOut = await Effect.runPromise(
      invokeMappedHttpAgent({ ...makeAgent(false), timeouts: { attempt_ms: 10 } }, request),
    );

    expect(timedOut.status).toBe('invocation_error');

    if (timedOut.status !== 'invocation_error') throw new Error('Expected timeout.');
    expect(timedOut.error.code).toBe('timeout');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);

    const cancelled = await Effect.runPromise(
      invokeMappedHttpAgent(makeAgent(false), request, {
        signal: controller.signal,
      }),
    );

    expect(cancelled.status).toBe('invocation_error');

    if (cancelled.status !== 'invocation_error') throw new Error('Expected cancellation.');
    expect(cancelled.error.code).toBe('cancelled');
  });

  it('follows same-origin 307 redirects but rejects origin changes and prohibited URLs', async () => {
    const foreign = await startServer((_incoming, response) => response.end('{}'));

    const fixture = await startServer((incoming, response) => {
      if (incoming.url?.startsWith('/invoke/')) {
        response.statusCode = 307;
        response.setHeader(
          'location',
          incoming.headers['x-mode'] === 'foreign' ? `${foreign.origin}/target` : '/target',
        );
        response.end();

        return;
      }

      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: { result: 'ok' } }));
    });

    expect(
      (await Effect.runPromise(invokeMappedHttpAgent(directAgent(fixture.origin), request))).status,
    ).toBe('ok');

    const foreignResult = await Effect.runPromise(
      invokeMappedHttpAgent(directAgent(fixture.origin), request, {
        headers: { 'x-mode': 'foreign' },
      }),
    );

    expect(foreignResult.status).toBe('invocation_error');

    const prohibited = await Effect.runPromise(
      invokeMappedHttpAgent(directAgent('http://169.254.169.254'), request),
    );

    expect(prohibited.status).toBe('invocation_error');
  });

  it('redacts escaped response evidence and records an authored remote job id', async () => {
    const secret = 'quote"\\secret';

    const fixture = await startServer((_incoming, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: { result: 'ok' }, echo: secret, job: 'remote-7' }));
    });

    let agent = directAgent(fixture.origin);
    agent = {
      ...agent,
      transport: {
        ...agent.transport,
        extraction: { ...agent.transport.extraction, remote_job_id_pointer: '/job' },
      },
    };

    const result = await Effect.runPromise(
      invokeMappedHttpAgent(agent, request, { secrets: [secret] }),
    );

    expect(result.status).toBe('ok');
    expect(result.rawExcerpt?.text).toContain('[REDACTED]');
    expect(result.rawExcerpt?.text).not.toContain(secret);
    expect(result.rawExcerpt?.text).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(result.diagnostics).toMatchObject({ remoteJobId: 'remote-7' });

    agent = {
      ...agent,
      transport: {
        ...agent.transport,
        extraction: { ...agent.transport.extraction, remote_job_id_pointer: '/missing' },
      },
    };
    expect(
      (await Effect.runPromise(invokeMappedHttpAgent(agent, request))).diagnostics,
    ).not.toHaveProperty('remoteJobId');
    agent = {
      ...agent,
      transport: {
        ...agent.transport,
        extraction: { ...agent.transport.extraction, remote_job_id_pointer: '/data' },
      },
    };
    expect(await Effect.runPromise(invokeMappedHttpAgent(agent, request))).toMatchObject({
      status: 'invocation_error',
      error: { code: 'invalid_envelope' },
    });
  });

  it('performs zero network I/O for pre-cancelled, authority-templated, and oversized requests', async () => {
    let requests = 0;

    const fixture = await startServer((_incoming, response) => {
      requests += 1;
      response.end(JSON.stringify({ data: { result: 'unexpected' } }));
    });

    const controller = new AbortController();
    controller.abort();

    const cancelled = await Effect.runPromise(
      invokeMappedHttpAgent(directAgent(fixture.origin), request, {
        signal: controller.signal,
      }),
    );

    expect(cancelled).toMatchObject({ status: 'invocation_error', error: { code: 'cancelled' } });

    let authority = directAgent(fixture.origin);

    if (authority.transport.kind !== 'http') throw new Error('Expected direct HTTP transport.');
    authority = {
      ...authority,
      transport: {
        ...authority.transport,
        request: {
          ...authority.transport.request,
          url: `http://{{input/question}}:${new URL(fixture.origin).port}/x`,
        },
      },
    };
    expect((await Effect.runPromise(invokeMappedHttpAgent(authority, request))).status).toBe(
      'invocation_error',
    );

    let oversized = directAgent(fixture.origin, { limits: { request_bytes: 80 } });

    if (oversized.transport.kind !== 'http') throw new Error('Expected direct HTTP transport.');
    oversized = {
      ...oversized,
      transport: {
        ...oversized.transport,
        request: {
          ...oversized.transport.request,
          body: undefined,
          query: { large: '{{input/question}}'.repeat(30) },
        },
      },
    };
    expect((await Effect.runPromise(invokeMappedHttpAgent(oversized, request))).status).toBe(
      'invocation_error',
    );
    expect(requests).toBe(0);
  });

  it('caps hostile non-2xx bodies and records real retry durations', async () => {
    let requests = 0;

    const fixture = await startServer((_incoming, response) => {
      requests += 1;
      setTimeout(() => {
        response.statusCode = requests === 1 ? 503 : 200;
        response.setHeader('content-type', 'application/json');
        response.end(
          requests === 1
            ? JSON.stringify({ error: 'x'.repeat(256) })
            : JSON.stringify({ data: { result: 'ok' } }),
        );
      }, 20);
    });

    const capped = await Effect.runPromise(
      invokeMappedHttpAgent(
        directAgent(fixture.origin, { limits: { response_bytes: 64 } }),
        request,
      ),
    );

    expect(capped).toMatchObject({
      status: 'invocation_error',
      error: { code: 'output_cap_exceeded' },
    });

    requests = 0;
    const retryStartedAt = performance.now();

    const retried = await Effect.runPromise(
      invokeMappedHttpAgent(
        directAgent(fixture.origin, {
          retry: { retries: 1, backoff: { kind: 'fixed', delay_ms: 200 } },
          limits: { response_bytes: 1_024 },
        }),
        request,
      ),
    );

    const retryElapsedMs = performance.now() - retryStartedAt;
    expect(retried.status).toBe('ok');
    expect(retried.attempts[0]?.durationMs).toBeGreaterThanOrEqual(15);
    expect(retried.attempts).toHaveLength(2);
    const terminalDurationMs = retried.attempts[1]?.durationMs ?? Number.POSITIVE_INFINITY;
    // The fixed backoff is intentionally much larger than either local request.
    expect(retryElapsedMs - terminalDurationMs).toBeGreaterThanOrEqual(150);
  });

  it('closes a stalled non-2xx response socket before returning its idle timeout', async () => {
    let peerSocket: IncomingMessage['socket'] | undefined;
    let observePeerClose: (() => void) | undefined;

    const peerClosed = new Promise<void>((resolve) => {
      observePeerClose = resolve;
    });

    const fixture = await startServer((incoming, response) => {
      peerSocket = incoming.socket;
      incoming.socket.once('close', () => observePeerClose?.());
      response.statusCode = 503;
      response.flushHeaders();
    });

    try {
      const stalled = await Effect.runPromise(
        invokeMappedHttpAgent(
          directAgent(fixture.origin, { timeouts: { idle_ms: 25, attempt_ms: 500 } }),
          request,
        ),
      );

      expect(stalled).toMatchObject({
        status: 'invocation_error',
        error: { code: 'timeout' },
      });
      await peerClosed;
      expect(peerSocket?.destroyed).toBe(true);
    } finally {
      peerSocket?.destroy();

      if (peerSocket !== undefined) await peerClosed;
    }
  });

  it('fails authored terminal polling failures', async () => {
    let submissions = 0;

    const fixture = await startServer((incoming, response) => {
      response.setHeader('content-type', 'application/json');

      if (incoming.url === '/submit') {
        submissions += 1;
        response.end(JSON.stringify({ job: 'job-9', status_url: '/jobs/job-9' }));

        return;
      }

      response.end(JSON.stringify({ status: 'failed', error: { message: 'provider failed' } }));
    });

    const poller: HttpAgentResource = {
      schema: AGENT_RESOURCE_SCHEMA_ID,
      id: 'failing-poller',
      name: 'Failing poller',
      transport: {
        kind: 'polling',
        lifecycle: 'external',
        submit: { url: `${fixture.origin}/submit`, method: 'POST' },
        job_id_pointer: '/job',
        status_pointer: '/status',
        success_values: ['done'],
        failure_values: ['failed'],
        status_url_pointer: '/status_url',
        extraction: { result_pointer: '/answer', error_pointer: '/error' },
        minimum_interval_ms: 1,
        maximum_interval_ms: 2,
      },
    };

    const failed = await Effect.runPromise(invokeMappedHttpAgent(poller, request));
    expect(failed).toMatchObject({
      status: 'invocation_error',
      error: { message: 'provider failed' },
    });
    expect(failed.diagnostics).not.toHaveProperty('remoteJobId');
    expect(submissions).toBe(1);
  });

  it('serializes authored raw/form bodies byte for byte', async () => {
    let observed = '';

    const fixture = await startServer((incoming, response) => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('end', () => {
        observed = Buffer.concat(chunks).toString('utf8');
        response.end(JSON.stringify({ data: { result: 'ok' } }));
      });
    });

    let agent = directAgent(fixture.origin);

    if (agent.transport.kind !== 'http') throw new Error('Expected direct HTTP transport.');
    agent = {
      ...agent,
      transport: {
        ...agent.transport,
        request: {
          ...agent.transport.request,
          body: 'prompt={{input/question}}&mode=fast',
          body_encoding: 'raw',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
        },
      },
    };
    expect((await Effect.runPromise(invokeMappedHttpAgent(agent, request))).status).toBe('ok');
    expect(observed).toBe('prompt=hello world&mode=fast');
  });
});
