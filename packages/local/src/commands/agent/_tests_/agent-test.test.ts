import { valueFromExit } from '../../../internal/effect-exit.js';
import * as Effect from 'effect/Effect';
import {
  CliCleanupError,
  ProcessCleanupError,
  CallbackCleanupError,
  StreamCleanupError,
  WebSocketCleanupError,
  AgentInvocationError,
  type InvocationAttempt,
} from '@attest/executor';
import * as Cause from 'effect/Cause';
import { startupFailure } from '../adapter/invoke-resolved-agent.js';
import { redactInvocation } from '../adapter/evidence-redaction.js';
import { mkdtemp, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { StoredCaseExecution } from '@attest/core';
import { testNativeAgentConnection } from '../adapter/test-native-agent.js';
import { COMMAND_REQUEST_SCHEMA_ID, isString, type AgentResource } from '@attest/contracts';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { LocalError } from '../../../errors/index.js';
import { runAgentTestCommand } from '../test.js';
import { addAgent, createAgentProject, snapshotFiles } from './support/agent-project.js';

const REDACTED = '[REDACTED]';

const originalSecret = process.env.ATTEST_SOURCE_SECRET;

const nativeAgent = (
  id: string,
  script: string,
  extra: Partial<AgentResource> = {},
): AgentResource => ({
  schema: 'attest.agent',
  id,
  name: id,
  transport: {
    kind: 'native_cli',
    lifecycle: 'per_case',
    argv: [process.execPath, '-e', script],
    // The script text must not name a credential, so the secret arrives as ATTEST_ECHO_VALUE.
    env: { ATTEST_ECHO_VALUE: { from_env: 'ATTEST_SOURCE_SECRET' } },
  },
  ...extra,
});

const probe = (root: string, agentId: string, signal?: AbortSignal) =>
  Effect.runPromiseExit(
    runAgentTestCommand({
      project: root,
      request: {
        schema: COMMAND_REQUEST_SCHEMA_ID,
        command: 'agent.test',
        agent_id: agentId,
        input: {},
      },
      signal,
      workingDirectory: root,
    }),
  ).then(valueFromExit);

const HANG = 'process.stdin.resume(); setInterval(() => undefined, 1000);';

afterEach(() => {
  vi.unstubAllGlobals();

  if (originalSecret === undefined) delete process.env.ATTEST_SOURCE_SECRET;
  else process.env.ATTEST_SOURCE_SECRET = originalSecret;
});

describe('agent test command', () => {
  it('classifies an attempt timeout and a caller cancellation without writing project bytes', async () => {
    const root = await createAgentProject();
    process.env.ATTEST_SOURCE_SECRET = 'unused';
    await addAgent(root, nativeAgent('slow', HANG, { timeouts: { attempt_ms: 20 } }));
    await addAgent(root, nativeAgent('stuck', HANG));
    const before = await snapshotFiles(root);

    await expect(probe(root, 'slow')).rejects.toMatchObject({
      code: 'invocation_failed',
      details: { invocation_code: 'timeout' },
    });
    const controller = new AbortController();
    const pending = probe(root, 'stuck', controller.signal);
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    expect(await snapshotFiles(root)).toEqual(before);
  }, 15_000);

  it('redacts env-bound secrets and declared argv positions from success and failure evidence', async () => {
    const root = await createAgentProject();
    process.env.ATTEST_SOURCE_SECRET = 'literal-super-secret';
    const argvSecret = 's3cr3t-value';

    const echo = `
      process.stdin.resume();
      process.stdin.on('end', () => process.stdout.write(JSON.stringify({
        protocol: 'attest.agent-invocation',
        output: { value: process.env.ATTEST_ECHO_VALUE, argv: process.argv.slice(1) },
        trace: { schema: 'attest.trace', trace_id: process.env.ATTEST_ECHO_VALUE, spans: [] },
      })));
    `;

    let success = nativeAgent('success', echo, { redaction: { argv_positions: [3] } });

    if (success.transport.kind !== 'native_cli') throw new Error('Expected a native agent.');
    success = {
      ...success,
      transport: { ...success.transport, argv: [...success.transport.argv, argvSecret] },
    };
    await addAgent(root, success);
    await addAgent(
      root,
      nativeAgent(
        'hostile',
        "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('invalid:' + process.env.ATTEST_ECHO_VALUE));",
      ),
    );

    const probed = await probe(root, 'success');
    expect(probed.result.response).toMatchObject({
      output: { value: REDACTED, argv: [REDACTED] },
      trace: { trace_id: REDACTED },
    });
    expect(JSON.stringify(probed)).not.toContain('literal-super-secret');
    expect(JSON.stringify(probed)).not.toContain(argvSecret);

    const failed: unknown = await probe(root, 'hostile').catch((cause: unknown) => cause);
    expect(failed).toMatchObject({
      code: 'invocation_failed',
      details: { invocation_code: 'invalid_envelope' },
    });
    expect(JSON.stringify(failed)).not.toContain('literal-super-secret');
  });

  it.each([
    ['{"data":{"id":"x1","reply":"Hi"}}', 'Import it again with `--response-pointer /data/reply'],
    ['{"note":"Hi"}', 'Import it again with `--response-pointer /note'],
    // Without a reply to read, no field can be suggested.
    ['no JSON', 'Check what the agent replies.'],
  ])('names the flag that reads the answer from %s', async (reply, hint) => {
    const root = await createAgentProject();
    const server = createServer((_request, response) => response.end(reply));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void server.close());
    const address = server.address();

    if (address === null || isString(address)) throw new Error('Expected a TCP port.');
    await addAgent(root, {
      schema: 'attest.agent',
      id: 'chat',
      name: 'Chat',
      transport: {
        kind: 'http',
        lifecycle: 'external',
        response_mode: 'mapped',
        request: { url: `http://127.0.0.1:${address.port}/`, method: 'POST', body: '{{input}}' },
        extraction: { result_pointer: '/answer' },
      },
    });

    const failure = await probe(root, 'chat').catch((cause: unknown) => cause);

    if (!(failure instanceof LocalError)) throw new Error('Expected a LocalError.');
    expect(failure.code).toBe('invocation_failed');
    expect(failure.hint).toContain(hint);
  });

  it('sends resolved HTTP header references and redacts them, declared headers, and retries from evidence', async () => {
    const root = await createAgentProject();
    const secret = 'http"\\super-secret';
    process.env.ATTEST_SOURCE_SECRET = secret;
    const seen: (string | null)[] = [];
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      seen.push(headers.get('authorization'));

      if (seen.length === 1) return Promise.resolve(new Response('temporary', { status: 503 }));

      const output = {
        authorization: headers.get('authorization'),
        opaque: headers.get('x-opaque'),
      };

      return Promise.resolve(
        new Response(JSON.stringify({ protocol: 'attest.agent-invocation', output }), {
          status: 200,
        }),
      );
    });
    await addAgent(root, {
      schema: 'attest.agent',
      id: 'http-agent',
      name: 'HTTP',
      transport: {
        kind: 'http',
        lifecycle: 'external',
        response_mode: 'attest_envelope',
        request: {
          url: 'https://agent.example/invoke',
          method: 'POST',
          headers: {
            Authorization: { from_env: 'ATTEST_SOURCE_SECRET' },
            'X-Opaque': 'opaque-header-value',
          },
        },
        extraction: { result_pointer: '' },
      },
      redaction: { headers: ['Authorization', 'x-opaque'] },
      retry: { retries: 1, backoff: { kind: 'none' } },
    });

    const probed = await probe(root, 'http-agent');
    expect(seen).toEqual([secret, secret]);
    expect(probed.result).toMatchObject({
      attempt_count: 2,
      attempts: [
        { attempt: 1, invocation_code: 'http_status', status: 'invocation_error' },
        { attempt: 2, status: 'ok' },
      ],
      response: { output: { authorization: REDACTED, opaque: REDACTED } },
    });
    const evidence = JSON.stringify(probed);
    expect(evidence).not.toContain('super-secret');
    expect(evidence).not.toContain('opaque-header-value');
  });

  it('reports a managed runtime that cannot start as an invocation failure', async () => {
    const root = await createAgentProject();
    await addAgent(root, {
      schema: 'attest.agent',
      id: 'missing-startup',
      name: 'Missing startup',
      transport: {
        kind: 'background_cli',
        lifecycle: 'per_run',
        start_argv: ['/definitely/missing/attest-agent'],
        readiness: { kind: 'stderr', pattern: 'READY' },
        invoke: { method: 'POST', url: 'http://127.0.0.1:41989/invoke' },
        extraction: { result_pointer: '/output' },
        stop_timeout_ms: 50,
      },
      timeouts: { connect_ms: 1_000, attempt_ms: 1_000 },
    });
    await expect(probe(root, 'missing-startup')).rejects.toMatchObject({
      code: 'invocation_failed',
      details: { invocation_code: 'spawn_failed' },
    });
  });
});

it('records completed CLI evidence and a warning when cleanup is unconfirmed', async () => {
  const root = await realpath(await createAgentProject());
  const directory = await mkdtemp(join(tmpdir(), 'attest-recorded-cleanup-'));
  const pidFile = join(directory, 'owned-pids');
  await writeFile(join(directory, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });
  await writeFile(pidFile, '');

  const configured = nativeAgent(
    'cleanup',
    `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    fs.appendFileSync(${JSON.stringify(pidFile)}, child.pid + '\\n');
    child.unref();
    setTimeout(() => process.stdout.write(JSON.stringify({ protocol: 'attest.agent-invocation', output: 'completed' })), 150);
  `,
    { retry: { retries: 1, backoff: { kind: 'none' } } },
  );

  const recorded: StoredCaseExecution[] = [];

  try {
    process.env.ATTEST_SOURCE_SECRET = 'unused';
    vi.stubEnv('PATH', directory);
    await expect(
      Effect.runPromiseExit(
        testNativeAgentConnection({
          agent: configured,
          input: {},
          projectRoot: root,
          onExecution: (execution) =>
            Effect.sync(() => {
              recorded.push(execution);
            }),
        }),
      ).then(valueFromExit),
    ).resolves.toMatchObject({
      response: { output: 'completed' },
      warnings: [{ code: 'process_cleanup_unconfirmed' }],
    });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      outcome: 'completed',
      warnings: [{ code: 'process_cleanup_unconfirmed' }],
      diagnostics: { exitCode: 0 },
      attempts: [
        {
          status: 'ok',
          diagnostics: { exitCode: 0 },
        },
      ],
    });
    expect(recorded[0]?.attempts?.[0]?.rawExcerpt?.text).toContain('completed');
    expect((await readFile(pidFile, 'utf8')).trim().split('\n')).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();

    for (const value of (await readFile(pidFile, 'utf8')).trim().split('\n').filter(Boolean)) {
      try {
        process.kill(Number(value), 'SIGKILL');
      } catch {
        /* The owned fixture may already have exited. */
      }
    }

    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

it.each(['ok', 'invocation_error'] as const)(
  'preserves survivor evidence when projecting %s CLI cleanup failure',
  (status) => {
    const evidence = {
      diagnostics: { exitCode: 0, unreapedProcessIds: [424242] },
      durationMs: 12,
      warnings: [],
      rawExcerpt: { text: 'completed bytes', truncated: false, sha256: 'a'.repeat(64) },
    };

    const attempt: InvocationAttempt =
      status === 'ok'
        ? { ...evidence, status, raw: { output: 'completed' } }
        : { ...evidence, status, error: new AgentInvocationError('timeout', 'CLI timed out.') };

    const cleanup = new CliCleanupError({ causes: [], attempt });
    const projected = startupFailure(cleanup, 100);
    expect(projected).toMatchObject({ error: { applicationStarted: true } });
    const result = redactInvocation(projected, []);
    expect(result).toMatchObject({
      status: 'invocation_error',
      diagnostics: evidence.diagnostics,
      durationMs: 12,
      rawExcerpt: evidence.rawExcerpt,
      error: { code: status === 'ok' ? 'network' : 'timeout' },
      attempts: [{ diagnostics: evidence.diagnostics, rawExcerpt: evidence.rawExcerpt }],
    });

    const doubt = 'CLI cleanup could not be confirmed.';

    // The agent's own failure stays readable, and what is uncertain after it is a warning.
    expect(result).toMatchObject(
      status === 'ok'
        ? { error: { message: doubt }, warnings: [] }
        : {
            error: { message: 'CLI timed out.' },
            warnings: [{ code: 'transport_cleanup_unconfirmed', message: doubt }],
          },
    );
  },
);

it.each(['callback', 'stream', 'websocket'] as const)(
  'records completed %s evidence and earlier attempts when cleanup fails',
  (kind) => {
    const earlier: InvocationAttempt = {
      status: 'invocation_error',
      error: new AgentInvocationError('http_status', 'Trigger returned 503.', { httpStatus: 503 }),
      diagnostics: { httpStatus: 503 },
      durationMs: 3,
      warnings: [],
    };

    const terminal: InvocationAttempt = {
      status: 'ok',
      raw: { output: 'completed' },
      diagnostics: { httpStatus: 202 },
      durationMs: 12,
      rawExcerpt: { text: 'completed bytes', truncated: false, sha256: 'b'.repeat(64) },
      warnings: [],
    };

    const CleanupError = kind === 'callback' ? CallbackCleanupError : StreamCleanupError;

    const cleanup =
      kind === 'websocket'
        ? new WebSocketCleanupError(
            { ...terminal, attempts: [earlier, terminal] },
            Cause.die(new Error('Socket close failed.')),
          )
        : new CleanupError(new AgentInvocationError('network', 'HTTP cleanup was not confirmed.'), {
            ...terminal,
            attempts: [earlier, terminal],
          });

    const projected = startupFailure(cleanup, 99);
    expect(projected).toMatchObject({ error: { applicationStarted: true } });
    const result = redactInvocation(projected, []);
    expect(result).toMatchObject({
      status: 'invocation_error',
      durationMs: 12,
      diagnostics: { httpStatus: 202 },
      rawExcerpt: terminal.rawExcerpt,
      error: {
        code: kind === 'websocket' ? 'timeout' : 'network',
        message:
          kind === 'websocket'
            ? 'WebSocket close handshake could not be confirmed.'
            : kind === 'callback'
              ? 'Callback cleanup could not be confirmed.'
              : 'Streaming cleanup could not be confirmed.',
      },
      attempts: [
        { diagnostics: { httpStatus: 503 } },
        {
          status: 'invocation_error',
          diagnostics: { httpStatus: 202 },
          rawExcerpt: terminal.rawExcerpt,
        },
      ],
    });
  },
);

it('preserves a failed WebSocket primary and its warnings during cleanup projection', () => {
  const terminal: InvocationAttempt = {
    status: 'invocation_error',
    error: new AgentInvocationError('cancelled', 'Caller cancelled.'),
    diagnostics: { httpStatus: 101 },
    durationMs: 17,
    rawExcerpt: { text: 'retained socket evidence', truncated: false },
    warnings: [{ code: 'unknown_field', path: '$.extra', message: 'Retained warning.' }],
  };

  const cleanup = new WebSocketCleanupError(
    { ...terminal, attempts: [terminal] },
    Cause.die(new Error('Socket release failed.')),
  );

  const projected = startupFailure(cleanup, 99);
  expect(projected).toMatchObject({
    status: 'invocation_error',
    error: { code: 'cancelled', applicationStarted: true },
    diagnostics: terminal.diagnostics,
    durationMs: 17,
    rawExcerpt: terminal.rawExcerpt,
    warnings: terminal.warnings,
    attempts: [{ warnings: terminal.warnings, durationMs: 17 }],
  });

  if (projected.status !== 'invocation_error') throw new Error('Expected failed evidence.');
  expect(projected.error).toBe(cleanup);
  expect(projected.error.message).toContain('Caller cancelled.');
});

it.each(['ok', 'invocation_error'] as const)(
  'retains completed process evidence and earlier attempts after %s cleanup failure',
  (status) => {
    const earlier: InvocationAttempt = {
      status: 'invocation_error',
      error: new AgentInvocationError('network', 'Earlier attempt'),
      diagnostics: { httpStatus: 503 },
      durationMs: 1,
      warnings: [],
    };

    const evidence = {
      diagnostics: { exitCode: 0 },
      durationMs: 12,
      warnings: [],
      rawExcerpt: { text: 'completed bytes', truncated: false, sha256: 'a'.repeat(64) },
    };

    const terminal: InvocationAttempt =
      status === 'ok'
        ? { ...evidence, status, raw: { output: 'completed' } }
        : { ...evidence, status, error: new AgentInvocationError('timeout', 'Primary timeout') };

    const completed = { ...terminal, attempts: [earlier, terminal] };
    const projected = startupFailure(new ProcessCleanupError([], completed), 100);
    expect(projected).toMatchObject({
      status: 'invocation_error',
      error: { code: status === 'ok' ? 'network' : 'timeout', applicationStarted: true },
      ...evidence,
    });
    expect(projected.attempts[0]).toBe(earlier);
    expect(projected.attempts[1]).toMatchObject({ status: 'invocation_error', ...evidence });
  },
);
