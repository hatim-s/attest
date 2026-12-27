import { openProcessSession } from './support/retained-process.js';
import { AgentInvocationError } from '../../../errors.js';
import { createServer as createNetServer } from 'node:net';
import { resolve, join } from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import {
  AGENT_PROTOCOL,
  AGENT_RESOURCE_SCHEMA_ID,
  isJsonObject,
  isNumber,
  isString,
  type AgentRequest,
} from '@attest/contracts';
import { describe, expect, it, vi } from 'vitest';

import { startLoopbackServer } from '../../../_tests_/support/loopback-server.js';
import {
  startBackgroundAgent as nativeStart,
  type BackgroundAgentResource,
} from '../background-adapter.js';

/** Retains the native process scope for each existing lifecycle fixture. */
const startBackgroundAgent = (...args: Parameters<typeof nativeStart>) =>
  openProcessSession(nativeStart(...args));

const fixture = resolve(import.meta.dirname, '../../../_tests_/fixtures/background-agent.cjs');

const freePort = async (): Promise<number> => {
  const server = createNetServer();
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const port = !isString(address) && address !== null ? address.port : 0;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));

  return port;
};

const request: AgentRequest = {
  protocol: AGENT_PROTOCOL,
  run_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  case_id: 'probe',
  input: { ping: true },
};

const agent = (
  port: number,
  readiness: BackgroundAgentResource['transport']['readiness'],
): BackgroundAgentResource => ({
  schema: AGENT_RESOURCE_SCHEMA_ID,
  id: 'background',
  name: 'Background',
  transport: {
    kind: 'background_cli',
    lifecycle: 'per_run',
    start_argv: [process.execPath, fixture, String(port)],
    readiness,
    invoke: { method: 'POST', url: `http://127.0.0.1:${String(port)}/invoke`, body: '{{request}}' },
    extraction: { result_pointer: '/output' },
    shutdown: { method: 'POST', url: `http://127.0.0.1:${String(port)}/shutdown` },
    stop_timeout_ms: 100,
  },
  timeouts: { connect_ms: 2_000, attempt_ms: 2_000 },
});

describe('background process adapter', () => {
  it.each(['before', 'during'] as const)(
    'rejects cancellation %s service startup',
    async (timing) => {
      const port = await freePort();
      let session: Awaited<ReturnType<typeof startBackgroundAgent>> | undefined;
      const controller = new AbortController();

      if (timing === 'before') controller.abort();

      try {
        const startup = startBackgroundAgent(
          agent(port, { kind: 'stderr', pattern: `READY ${String(port)}` }),
          {
            cwd: process.cwd(),
            env: { PATH: process.env.PATH ?? '' },
            signal: controller.signal,
          },
        ).then((started) => {
          session = started;

          return started;
        });

        controller.abort();
        await expect(startup).rejects.toMatchObject({ code: 'cancelled' });
      } finally {
        await session?.close();
      }
    },
  );

  it.each(['http', 'tcp', 'stderr'] as const)(
    'waits for %s readiness, invokes, and shuts down',
    async (kind) => {
      const port = await freePort();

      const readiness =
        kind === 'http'
          ? ({ kind, url: `http://127.0.0.1:${String(port)}/ready` } as const)
          : kind === 'tcp'
            ? ({ kind, host: '127.0.0.1', port } as const)
            : ({ kind, pattern: `READY ${String(port)}` } as const);

      const session = await startBackgroundAgent(agent(port, readiness), {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? '' },
      });

      const result = await session.invoke(request);
      expect(result.status).toBe('ok');

      if (result.status === 'ok' && result.report?.ok && 'output' in result.report.value) {
        expect(result.report.value.output).toEqual({ ping: true });
      }

      await session.close();
    },
  );

  it('bounds startup and rejects non-loopback managed endpoints', async () => {
    const port = await freePort();
    await expect(
      startBackgroundAgent(
        { ...agent(port, { kind: 'stderr', pattern: 'NEVER' }), timeouts: { connect_ms: 20 } },
        { cwd: process.cwd(), env: { PATH: process.env.PATH ?? '' } },
      ),
    ).rejects.toMatchObject({ code: 'timeout' });
    await expect(
      startBackgroundAgent(
        {
          ...agent(port, { kind: 'tcp', host: '127.0.0.1', port }),
          transport: {
            ...agent(port, { kind: 'tcp', host: '127.0.0.1', port }).transport,
            invoke: { method: 'POST', url: 'https://example.com/invoke' },
          },
        },
        { cwd: process.cwd(), env: { PATH: process.env.PATH ?? '' } },
      ),
    ).rejects.toMatchObject({ code: 'network' });
  });

  it.each(['connect_ms', 'run_ms'] as const)(
    'supports a %s deadline beyond the native timer range',
    async (field) => {
      const port = await freePort();
      const configured = agent(port, { kind: 'stderr', pattern: `READY ${String(port)}` });

      const session = await startBackgroundAgent(
        { ...configured, timeouts: { ...configured.timeouts, [field]: 2 ** 32 } },
        { cwd: process.cwd(), env: { PATH: process.env.PATH ?? '' } },
      );

      const warnings = vi.spyOn(process, 'emitWarning');

      try {
        expect(await session.invoke(request)).toMatchObject({ status: 'ok' });
        expect(warnings.mock.calls.map(([message]) => String(message))).not.toContainEqual(
          expect.stringContaining('does not fit into a 32-bit signed integer'),
        );
      } finally {
        warnings.mockRestore();
        await session.close();
      }
    },
  );

  it('classifies the run deadline as timeout and still cleans up the service', async () => {
    const port = await freePort();

    let configured = agent(port, {
      kind: 'http',
      url: `http://127.0.0.1:${String(port)}/ready`,
    });

    configured = {
      ...configured,
      transport: {
        ...configured.transport,
        start_argv: [...configured.transport.start_argv, 'slow'],
      },
    };
    configured = {
      ...configured,
      timeouts: { connect_ms: 2_000, attempt_ms: 3_000, run_ms: 1_000 },
    };

    const session = await startBackgroundAgent(configured, {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '' },
    });

    const result = await session.invoke(request);
    expect(result.status).toBe('invocation_error');

    if (result.status === 'invocation_error') expect(result.error.code).toBe('timeout');
    await session.close();
  });

  it('reports stderr-readiness exit immediately with bounded startup evidence', async () => {
    const port = await freePort();
    let configured = agent(port, { kind: 'stderr', pattern: 'NEVER' });
    configured = {
      ...configured,
      timeouts: { ...configured.timeouts, connect_ms: 6_000 },
      transport: {
        ...configured.transport,
        start_argv: [...configured.transport.start_argv, 'exit-before-ready'],
      },
    };
    const started = Date.now();

    const failure: unknown = await startBackgroundAgent(configured, {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '' },
    }).catch((cause: unknown) => cause);

    expect(failure).toMatchObject({ code: 'nonzero_exit' });

    if (!(failure instanceof AgentInvocationError) || failure.diagnostics === undefined) {
      throw new Error('Expected bounded startup diagnostics.');
    }

    expect(failure.diagnostics).toMatchObject({ exitCode: 23 });
    expect(JSON.stringify(failure.diagnostics)).toContain('startup failed');
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it('preserves caller cancellation while waiting for stderr readiness', async () => {
    const port = await freePort();
    let configured = agent(port, { kind: 'stderr', pattern: 'NEVER' });
    configured = {
      ...configured,
      transport: {
        ...configured.transport,
        start_argv: [...configured.transport.start_argv, 'silent'],
      },
    };
    const controller = new AbortController();

    const startup = startBackgroundAgent(configured, {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '' },
      signal: controller.signal,
    });

    setTimeout(() => controller.abort(), 20);
    await expect(startup).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('keeps invoke and shutdown credentials endpoint-scoped', async () => {
    const processPort = await freePort();
    let invokeCredential: string | undefined;
    let shutdownCredential: string | undefined;
    let invokeQuery = '';
    let shutdownQuery = '';

    const invokeServer = await startLoopbackServer((message, response) => {
      invokeCredential = isString(message.headers['x-invoke'])
        ? message.headers['x-invoke']
        : undefined;
      invokeQuery = message.url ?? '';
      response.setHeader('content-type', 'application/json');
      response.end('{"output":{"ok":true}}');
    });

    const shutdownServer = await startLoopbackServer((message, response) => {
      shutdownCredential = isString(message.headers['x-shutdown'])
        ? message.headers['x-shutdown']
        : undefined;
      shutdownQuery = message.url ?? '';
      response.writeHead(204).end();
    });

    let configured = agent(processPort, {
      kind: 'stderr',
      pattern: `READY ${String(processPort)}`,
    });

    configured = {
      ...configured,
      transport: {
        ...configured.transport,
        invoke: { ...configured.transport.invoke, url: `${invokeServer.url}/invoke` },
      },
    };
    configured = {
      ...configured,
      transport: {
        ...configured.transport,
        shutdown: { method: 'POST', url: `${shutdownServer.url}/shutdown` },
      },
    };

    try {
      const session = await startBackgroundAgent(configured, {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? '' },
        invokeHeaders: { 'X-Invoke': 'invoke-secret' },
        invokeQuery: { invoke_token: 'invoke-query' },
        shutdownHeaders: { 'X-Shutdown': 'shutdown-secret' },
        shutdownQuery: { shutdown_token: 'shutdown-query' },
      });

      expect((await session.invoke(request)).status).toBe('ok');
      await session.close();
      expect(invokeCredential).toBe('invoke-secret');
      expect(invokeQuery).toContain('invoke_token=invoke-query');
      expect(invokeQuery).not.toContain('shutdown');
      expect(shutdownCredential).toBe('shutdown-secret');
      expect(shutdownQuery).toContain('shutdown_token=shutdown-query');
      expect(shutdownQuery).not.toContain('invoke');
    } finally {
      await Promise.all([invokeServer.close(), shutdownServer.close()]);
    }
  });

  it('terminates descendants retained before graceful parent shutdown', async () => {
    const port = await freePort();

    let configured = agent(port, {
      kind: 'stderr',
      pattern: `READY ${String(port)}`,
    });

    configured = {
      ...configured,
      transport: {
        ...configured.transport,
        start_argv: [...configured.transport.start_argv, 'reparent-descendant'],
      },
    };

    const session = await startBackgroundAgent(configured, {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '' },
    });

    const result = await session.invoke(request);

    if (result.status !== 'ok' || !result.report?.ok || !('output' in result.report.value)) {
      throw new Error('Expected descendant fixture output.');
    }

    const output = result.report.value.output;

    if (output === null || !isJsonObject(output) || !isNumber(output.descendant_pid))
      throw new Error('Expected descendant pid');
    const descendantPid = output.descendant_pid;
    await session.close();
    await expect
      .poll(() => {
        try {
          process.kill(descendantPid, 0);

          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
  });
});

it.each(['cancelled', 'timeout'] as const)(
  'keeps startup %s primary when background cleanup is unconfirmed',
  async (code) => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-background-cleanup-'));
    await writeFile(join(directory, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });
    const controller = new AbortController();
    const configured = agent(await freePort(), { kind: 'stderr', pattern: 'NEVER_READY' });

    try {
      vi.stubEnv('PATH', directory);

      const startup = startBackgroundAgent(
        {
          ...configured,
          timeouts: { connect_ms: 30 },
          transport: {
            ...configured.transport,
            start_argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
            shutdown: undefined,
            stop_timeout_ms: 0,
          },
        },
        { cwd: directory, env: { PATH: directory }, signal: controller.signal },
      );

      if (code === 'cancelled') controller.abort();
      await expect(startup).rejects.toMatchObject({
        code,
        cause: { cleanupFailure: { code: 'network' } },
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
