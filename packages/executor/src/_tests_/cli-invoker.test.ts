import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import type { AgentRequest } from '@attest/contracts';
import { mkdtemp, chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { invokeAgent } from '../invoke.js';
import { invokeCliAgent } from '../cli-invoker.js';
import { markCut } from '../internal/cut-text.js';
import * as processTree from '../internal/process-tree.js';
import type { NativeAgentTarget } from '../types.js';
import type { InvocationAttempt, InvokeOptions } from '../types.js';

/** Executes the native CLI owner at this fixture test boundary. */
const runCliAgent = (...args: Parameters<typeof invokeCliAgent>) =>
  Effect.runPromise(invokeCliAgent(...args));

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

const CANONICAL_AGENT_PATH = join(
  REPOSITORY_ROOT,
  'conformance/src/_tests_/fixtures/fake-agents/cli-agent.cjs',
);

const PRIVATE_FIXTURE_DIRECTORY = fileURLToPath(new URL('./fixtures/', import.meta.url));

const TEST_TIMEOUT_MS = 15_000;

const HEARTBEAT_SETTLE_MS = 700;

const FIXTURE_READINESS_TIMEOUT_MS = 30_000;

const request: AgentRequest = {
  protocol: 'attest.agent-invocation',
  run_id: '01J9ZK7Q2M5X8W4V3T2R1QPN0M',
  case_id: 'cli-fixture',
  input: { question: 'hello' },
};

const createCanonicalTarget = (behavior: string): Extract<NativeAgentTarget, { type: 'cli' }> => ({
  type: 'cli',
  command: [process.execPath, CANONICAL_AGENT_PATH, `--behavior=${behavior}`],
  cwd: { fresh: true },
});

const createPrivateFixtureTarget = (
  fixtureName: string,
): Extract<NativeAgentTarget, { type: 'cli' }> => ({
  type: 'cli',
  command: [process.execPath, join(PRIVATE_FIXTURE_DIRECTORY, fixtureName)],
  cwd: { fresh: true },
});

const createInlineTarget = (program: string): Extract<NativeAgentTarget, { type: 'cli' }> => ({
  type: 'cli',
  command: [process.execPath, '-e', program],
  cwd: { fresh: true },
});

const createEnvironment = (values: Record<string, string> = {}) => ({
  PATH: process.env.PATH ?? '',
  ...values,
});

const createOptions = (overrides: Partial<InvokeOptions> = {}): InvokeOptions => ({
  // Node process startup can exceed 2s when the whole suite spawns in parallel;
  // failure-classification tests override this with deliberately small values.
  timeoutMs: 8_000,
  outputCapBytes: 1024 * 1024,
  env: createEnvironment(),
  ...overrides,
});

/** Runs the deadline check with a process table for fixtures that spawn no children. */
const withEmptyProcessTable = (check: () => Promise<void>) => async () => {
  const directory = await mkdtemp(join(tmpdir(), 'attest-cli-deadline-'));

  try {
    await writeFile(join(directory, 'ps'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    vi.stubEnv('PATH', directory);
    await check();
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
};

const requireInvocationError = (
  attempt: InvocationAttempt,
): Extract<InvocationAttempt, { status: 'invocation_error' }> => {
  expect(attempt.status).toBe('invocation_error');

  if (attempt.status !== 'invocation_error') {
    throw new Error('Expected an invocation error');
  }

  return attempt;
};

const isMissingProcessError = (cause: unknown): cause is Error => {
  return cause instanceof Error && 'code' in cause && cause.code === 'ESRCH';
};

/** Polls kill(pid, 0) so process cleanup assertions tolerate asynchronous OS reaping. */
const waitForMissingProcessError = async (processId: number): Promise<Error> => {
  const deadline = Date.now() + FIXTURE_READINESS_TIMEOUT_MS;

  while (Date.now() < deadline) {
    try {
      process.kill(processId, 0);
    } catch (error) {
      if (isMissingProcessError(error)) {
        return error;
      }

      throw error;
    }

    await wait(25);
  }

  try {
    process.kill(processId, 0);
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }

  throw new Error(`Process ${processId} remained alive after cleanup`);
};

/** Waits for a hostile fixture to publish its PID before inspecting cleanup behavior. */
const readHeartbeat = async (heartbeatFile: string): Promise<string> => {
  const deadline = Date.now() + FIXTURE_READINESS_TIMEOUT_MS;

  while (Date.now() < deadline) {
    try {
      const contents = await readFile(heartbeatFile, 'utf8');

      if (contents.length > 0) {
        return contents;
      }
    } catch {
      // The fixture may not have created the heartbeat file yet.
    }

    await wait(25);
  }

  throw new Error(`Heartbeat file was not created: ${heartbeatFile}`);
};

/** Proves a killed process no longer appends to its heartbeat after transport cleanup returns. */
const expectHeartbeatStopped = async (heartbeatFile: string): Promise<void> => {
  const firstRead = await readHeartbeat(heartbeatFile);
  await wait(HEARTBEAT_SETTLE_MS);
  const secondRead = await readFile(heartbeatFile, 'utf8');
  expect(secondRead).toBe(firstRead);
};

/** Owns one temporary heartbeat directory so every hostile-process test cleans up its files. */
const withHeartbeatFile = async (run: (heartbeatFile: string) => Promise<void>): Promise<void> => {
  const directory = await mkdtemp(join(tmpdir(), 'attest-runner-'));

  try {
    await run(join(directory, 'heartbeat.log'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const parseHeartbeatProcessId = (contents: string): number => {
  const match = /^PID (\d+)/m.exec(contents);

  if (match?.[1] === undefined) {
    throw new Error(`Heartbeat has no PID: ${contents}`);
  }

  return Number(match[1]);
};

const parseStderrProcessId = (stderrExcerpt: string | undefined): number => {
  const match = /PID (\d+)/.exec(stderrExcerpt ?? '');

  if (match?.[1] === undefined) {
    throw new Error(`stderr did not contain a PID: ${stderrExcerpt ?? '<empty>'}`);
  }

  return Number(match[1]);
};

describe('invokeCliAgent', { timeout: TEST_TIMEOUT_MS }, () => {
  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'keeps a valid answer if removing its temporary directory fails',
    async () => {
      const fixture = await mkdtemp(join(tmpdir(), 'attest-cleanup-fixture-'));
      const marker = join(fixture, 'attempt');
      await writeFile(marker, '');

      try {
        const target = createInlineTarget(`
          const fs = require('node:fs');
          const path = require('node:path');
          const blocked = path.join(process.env.TMPDIR, '..', 'blocked');
          fs.mkdirSync(blocked);
          fs.writeFileSync(path.join(blocked, 'file'), 'owned fixture');
          fs.writeFileSync(${JSON.stringify(marker)}, blocked);
          fs.chmodSync(blocked, 0);
          console.log('{"protocol":"attest.agent-invocation","output":"done"}');
        `);

        const result = await Effect.runPromise(
          invokeAgent(target, request, {
            ...createOptions(),
            retries: 2,
          }),
        );

        expect(result).toMatchObject({
          status: 'ok',
          raw: { output: 'done' },
          attempts: [{ status: 'ok', warnings: [{ code: 'transport_cleanup_unconfirmed' }] }],
        });
        expect(JSON.stringify(result.warnings)).toContain('blocked');
      } finally {
        const blocked = await readFile(marker, 'utf8');

        if (blocked !== '') {
          await chmod(blocked, 0o700);
          await rm(join(blocked, '..'), { recursive: true, force: true });
        }

        await rm(fixture, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { input: 'one\0two', message: 'NUL byte' },
    { input: 'a'.repeat(2 * 1024 * 1024), message: "Pass it with --stdin '{{input}}'." },
  ])('rejects non-launchable mapped arguments without retrying', async ({ input, message }) => {
    const result = await Effect.runPromise(
      invokeAgent(
        {
          type: 'cli',
          command: [process.execPath, '{{input}}'],
          cwd: { fresh: true },
          mapping: { stdout: 'text' },
        },
        { ...request, input },
        { ...createOptions(), retries: 2 },
      ),
    );

    expect(result).toMatchObject({
      status: 'invocation_error',
      error: { code: 'spawn_failed', retryable: false },
      attempts: [{ status: 'invocation_error' }],
    });

    if (result.status === 'invocation_error') expect(result.error.message).toContain(message);
  });

  it('settles after a silent root exits while a helper holds the stdout pipe', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-silent-root-'));
    const marker = join(directory, 'helper-ended');

    const target = createInlineTarget(`
      const { spawn } = require('node:child_process');
      const helper = spawn(process.execPath, ['-e', 'setTimeout(() => require("node:fs").writeFileSync(process.argv[1], "yes"), 6500)', ${JSON.stringify(marker)}], { stdio: ['ignore', 'inherit', 'ignore'] });
      helper.unref();
      process.stdin.resume();
    `);

    try {
      const attempt = await runCliAgent(
        target,
        request,
        createOptions({ timeoutMs: 2_000, terminationGraceMs: 50 }),
      );

      expect(requireInvocationError(attempt).error.code).toBe('invalid_envelope');
      await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it('retains a valid reply if a helper holds the pipe and ps is absent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-cli-no-ps-'));
    const helperFile = join(directory, 'pid');
    vi.stubEnv('PATH', directory);

    try {
      const target = createInlineTarget(`
        const { spawn } = require('node:child_process');
        const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6500)'], { stdio: ['ignore', 'inherit', 'ignore'] });
        helper.unref();
        require('node:fs').writeFileSync(${JSON.stringify(helperFile)}, String(helper.pid));
        process.stdin.resume();
        process.stdout.write(JSON.stringify({ protocol: '${request.protocol}', output: 'accepted' }));
      `);

      const result = await Effect.runPromise(
        invokeAgent(target, request, { ...createOptions({ terminationGraceMs: 50 }), retries: 2 }),
      );

      expect(result).toMatchObject({ status: 'ok', raw: { output: 'accepted' } });
      expect(result.warnings).toContainEqual(
        expect.objectContaining({ code: 'process_observer_missing' }),
      );
      expect(result.attempts).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
      const pid = await readFile(helperFile, 'utf8').then(Number, () => undefined);

      if (pid !== undefined) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          if (!isMissingProcessError(error)) throw error;
        }
      }

      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it('redacts a stderr secret that crosses the last 4 KiB boundary', async () => {
    // The marker takes 19 of the 4,096 bytes, so the cut falls just before `SFX987`.
    const secret = 'sensitive-prefix-SFX987';

    const attempt = await runCliAgent(
      createInlineTarget(
        "process.stdin.resume(); process.stdin.on('end', () => { console.error(process.env.TEST_SECRET + 'a'.repeat(4070)); process.exit(1); });",
      ),
      request,
      createOptions({ env: createEnvironment({ TEST_SECRET: secret }), secrets: [secret] }),
    );

    expect(requireInvocationError(attempt).diagnostics.stderrExcerpt?.text).not.toContain('SFX987');
    expect(attempt.diagnostics.stderrExcerpt?.text).toContain('a'.repeat(4070));
  }, 15_000);

  it('writes the request and returns canonical parsed output', async () => {
    const attempt = await runCliAgent(createCanonicalTarget('happy'), request, createOptions());

    expect(attempt.status).toBe('ok');

    if (attempt.status === 'ok') {
      expect(attempt.raw).toEqual({ protocol: request.protocol, output: 'ok:cli-fixture' });
      expect(attempt.diagnostics.exitCode).toBe(0);
    }

    expect(attempt.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('returns an agent error envelope as unvalidated raw output', async () => {
    const program = `process.stdout.write(JSON.stringify({ protocol: '${request.protocol}', error: { message: 'failed', code: 'fixture_failure' } }));`;
    const attempt = await runCliAgent(createInlineTarget(program), request, createOptions());

    expect(attempt.status).toBe('ok');

    if (attempt.status === 'ok') {
      expect(attempt.raw).toMatchObject({ error: { code: 'fixture_failure' } });
    }
  });

  it(
    'times out the canonical hanging agent within the grace allowance',
    withEmptyProcessTable(async () => {
      const timeoutMs = 100;
      const startedAt = performance.now();

      const attempt = requireInvocationError(
        await runCliAgent(
          createCanonicalTarget('hang'),
          request,
          createOptions({ timeoutMs, terminationGraceMs: 500 }),
        ),
      );

      expect(attempt.error.code).toBe('timeout');
      expect(attempt.diagnostics.unreapedProcessIds).toBeUndefined();
      expect(performance.now() - startedAt).toBeLessThan(timeoutMs + 2_500);
      expect(attempt.durationMs).toBeGreaterThanOrEqual(timeoutMs);
    }),
  );

  it('kills a grandchild that escaped into a new session', async () => {
    await withHeartbeatFile(async (heartbeatFile) => {
      const controller = new AbortController();

      const running = runCliAgent(
        createPrivateFixtureTarget('session-escape-agent.cjs'),
        request,
        createOptions({
          timeoutMs: FIXTURE_READINESS_TIMEOUT_MS,
          terminationGraceMs: 500,
          signal: controller.signal,
          env: createEnvironment({ ORPHAN_HEARTBEAT_FILE: heartbeatFile }),
        }),
      );

      // The grandchild writes its first line once it runs in its own session.
      await readHeartbeat(heartbeatFile);
      controller.abort();
      const attempt = requireInvocationError(await running);

      expect(attempt.error.code).toBe('cancelled');
      expect(attempt.diagnostics.unreapedProcessIds).toBeUndefined();
      const processId = parseStderrProcessId(attempt.diagnostics.stderrExcerpt?.text);
      await expectHeartbeatStopped(heartbeatFile);
      expect(await waitForMissingProcessError(processId)).toMatchObject({ code: 'ESRCH' });
    });
  });

  it('sweeps a detached descendant created by a SIGTERM handler', async () => {
    await withHeartbeatFile(async (heartbeatFile) => {
      const controller = new AbortController();

      const running = runCliAgent(
        createPrivateFixtureTarget('sigterm-forks-setsid-agent.cjs'),
        request,
        createOptions({
          timeoutMs: FIXTURE_READINESS_TIMEOUT_MS,
          terminationGraceMs: 700,
          signal: controller.signal,
          env: createEnvironment({ ORPHAN_HEARTBEAT_FILE: heartbeatFile }),
        }),
      );

      // Stopping before the agent has its handler would kill it with nothing left to sweep.
      expect(await readHeartbeat(heartbeatFile)).toBe('READY\n');
      controller.abort();
      const attempt = requireInvocationError(await running);

      expect(attempt.error.code).toBe('cancelled');
      expect(attempt.diagnostics.unreapedProcessIds).toBeUndefined();
      const processId = parseHeartbeatProcessId(await readHeartbeat(heartbeatFile));
      await expectHeartbeatStopped(heartbeatFile);
      expect(await waitForMissingProcessError(processId)).toMatchObject({ code: 'ESRCH' });
    });
  });

  it(
    'uses SIGKILL after the configured SIGTERM grace period',
    withEmptyProcessTable(async () => {
      await withHeartbeatFile(async (heartbeatFile) => {
        const terminationGraceMs = 500;
        const controller = new AbortController();
        const signals: { pid: number; kind: NodeJS.Signals; at: number }[] = [];
        const send = process.kill.bind(process);

        const observe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
          if (signal === 'SIGTERM' || signal === 'SIGKILL') {
            signals.push({ pid, kind: signal, at: performance.now() });
          }

          return send(pid, signal);
        });

        try {
          const running = runCliAgent(
            createPrivateFixtureTarget('ignore-sigterm-agent.cjs'),
            request,
            createOptions({
              timeoutMs: FIXTURE_READINESS_TIMEOUT_MS,
              terminationGraceMs,
              signal: controller.signal,
              env: createEnvironment({ ORPHAN_HEARTBEAT_FILE: heartbeatFile }),
            }),
          );

          const ready = await Promise.race([
            readHeartbeat(heartbeatFile).then(() => true),
            running.then(() => false),
          ]);

          expect(ready).toBe(true);
          controller.abort();
          const attempt = requireInvocationError(await running);

          expect(attempt.error.code).toBe('cancelled');
          expect(attempt.diagnostics.unreapedProcessIds).toBeUndefined();
          const processId = parseStderrProcessId(attempt.diagnostics.stderrExcerpt?.text);
          const term = signals.find(({ pid, kind }) => pid === -processId && kind === 'SIGTERM');
          const kill = signals.find(({ pid, kind }) => pid === -processId && kind === 'SIGKILL');

          if (term === undefined || kill === undefined)
            throw new Error('Expected TERM and KILL for the agent group.');

          expect(kill.at - term.at).toBeGreaterThanOrEqual(terminationGraceMs - 75);
          expect(await waitForMissingProcessError(processId)).toMatchObject({ code: 'ESRCH' });
        } finally {
          controller.abort();
          observe.mockRestore();
        }
      });
    }),
  );

  it(
    'kills the canonical agent promptly when stdout exceeds the cap',
    withEmptyProcessTable(async () => {
      const startedAt = performance.now();

      const attempt = requireInvocationError(
        await runCliAgent(
          createCanonicalTarget('huge-output'),
          request,
          createOptions({
            outputCapBytes: 128 * 1024,
            timeoutMs: 10_000,
            terminationGraceMs: 500,
            env: createEnvironment({ AGENT_HUGE_BYTES: String(512 * 1024) }),
          }),
        ),
      );

      expect(attempt.error.code).toBe('output_cap_exceeded');
      expect(attempt.diagnostics.unreapedProcessIds).toBeUndefined();
      expect(attempt.rawExcerpt).toMatchObject({ truncated: true });
      expect(attempt.rawExcerpt?.text.length).toBeLessThanOrEqual(4096);
      expect(attempt.rawExcerpt?.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(performance.now() - startedAt).toBeLessThan(3_000);
    }),
  );

  it('gives caller cancellation precedence when timeout also expires', async () => {
    const abortController = new AbortController();

    const invocation = runCliAgent(
      createCanonicalTarget('hang'),
      request,
      createOptions({
        timeoutMs: 1,
        terminationGraceMs: 500,
        signal: abortController.signal,
      }),
    );

    abortController.abort();

    const attempt = requireInvocationError(await invocation);
    expect(attempt.error.code).toBe('cancelled');
    expect(attempt.durationMs).toBeGreaterThanOrEqual(0);
    expect(attempt.diagnostics.unreapedProcessIds).toBeUndefined();
  });

  it.each(['malformed-json', 'partial-stdout'])(
    'returns invalid_envelope for canonical %s output',
    async (behavior) => {
      const attempt = requireInvocationError(
        await runCliAgent(createCanonicalTarget(behavior), request, createOptions()),
      );

      expect(attempt.error.code).toBe('invalid_envelope');
      expect(attempt.rawExcerpt?.text.length).toBeGreaterThan(0);
      expect(attempt.warnings).toEqual([]);
    },
  );

  it('assembles canonical slow-drip output across streaming chunks', async () => {
    const attempt = await runCliAgent(
      createCanonicalTarget('slow-drip'),
      request,
      createOptions({
        env: createEnvironment({ AGENT_DRIP_MS: '1' }),
      }),
    );

    expect(attempt).toMatchObject({
      status: 'ok',
      raw: { protocol: request.protocol, output: 'ok:cli-fixture' },
    });
  });

  it('keeps canonical stderr noise out of the response envelope', async () => {
    const attempt = await runCliAgent(
      createCanonicalTarget('stderr-noise'),
      request,
      createOptions(),
    );

    expect(attempt).toMatchObject({
      status: 'ok',
      raw: { protocol: request.protocol, output: 'ok:cli-fixture' },
    });
    expect(attempt.diagnostics.stderrExcerpt?.text).toContain('fixture stderr noise 50');
  });

  it('reports the canonical non-zero exit code before parsing its valid envelope', async () => {
    const attempt = requireInvocationError(
      await runCliAgent(createCanonicalTarget('nonzero-exit'), request, createOptions()),
    );

    expect(attempt.error.code).toBe('nonzero_exit');
    expect(attempt.diagnostics.exitCode).toBe(3);
    expect(attempt.rawExcerpt?.text).toContain(request.protocol);
  });

  it(
    'classifies a valid envelope followed by exit 23 as nonzero_exit',
    withEmptyProcessTable(async () => {
      const attempt = requireInvocationError(
        await runCliAgent(
          createPrivateFixtureTarget('envelope-then-exit-23-agent.cjs'),
          request,
          createOptions(),
        ),
      );

      expect(attempt.error.code).toBe('nonzero_exit');
      expect(attempt.error.code).not.toBe('invalid_envelope');
      expect(attempt.diagnostics.exitCode).toBe(23);
    }),
  );

  it(
    'keeps a validated reply when a delayed process observation cannot confirm cleanup',
    async () => {
      const observe = vi
        .spyOn(processTree, 'observeProcessSnapshot')
        .mockImplementation(() =>
          Effect.sleep(60).pipe(Effect.as({ identities: [], available: false })),
        );

      try {
        const result = await Effect.runPromise(
          invokeAgent(createCanonicalTarget('happy'), request, { ...createOptions(), retries: 2 }),
        );

        expect(result).toMatchObject({
          status: 'ok',
          diagnostics: { exitCode: 0 },
          warnings: [{ code: 'process_cleanup_unconfirmed' }],
        });
        expect(result.attempts).toHaveLength(1);
        expect(observe).toHaveBeenCalled();
      } finally {
        observe.mockRestore();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it('cleans up a helper in the agent group after its parent exits normally', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-agent-group-'));
    const ready = join(directory, 'pid');
    let helper: number | undefined;

    try {
      const result = await Effect.runPromise(
        invokeAgent(
          createInlineTarget(`
            const fs = require('node:fs');
            const { spawn } = require('node:child_process');
            const code = "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60_000);";
            const helper = spawn(process.execPath, ['-e', code, process.env.HELPER_READY], { stdio: ['ignore', 'inherit', 'ignore'] });
            helper.unref();
            const wait = setInterval(() => {
              if (!fs.existsSync(process.env.HELPER_READY)) return;
              clearInterval(wait);
              console.log(JSON.stringify({ protocol: 'attest.agent-invocation', output: helper.pid }));
            }, 10);
            process.stdin.resume();
            setTimeout(() => process.exit(0), 60_000).unref();
          `),
          request,
          {
            ...createOptions({
              env: createEnvironment({ HELPER_READY: ready }),
              terminationGraceMs: 100,
            }),
            retries: 0,
          },
        ),
      );

      helper = Number(await readFile(ready, 'utf8'));

      expect(result.status).toBe('ok');
      await waitForMissingProcessError(helper).catch((cause: unknown) => {
        const evidence = JSON.stringify({
          diagnostics: result.diagnostics,
          warnings: result.warnings,
        });

        throw new Error(`Helper ${helper} survived process cleanup. ${evidence}`, { cause });
      });
    } finally {
      if (helper === undefined) {
        const receipt = await readFile(ready, 'utf8').catch(() => undefined);

        if (receipt !== undefined) helper = Number(receipt);
      }

      if (helper !== undefined) {
        try {
          process.kill(helper, 'SIGKILL');
        } catch (error) {
          if (!isMissingProcessError(error)) throw error;
        }
      }

      await rm(directory, { recursive: true, force: true });
    }
  }, 45_000);

  it('makes one attempt when the executable does not exist even with a retry budget', async () => {
    const target: Extract<NativeAgentTarget, { type: 'cli' }> = {
      type: 'cli',
      command: [join(PRIVATE_FIXTURE_DIRECTORY, 'missing-agent.cjs')],
      cwd: { fresh: true },
    };

    const result = await Effect.runPromise(
      invokeAgent(target, request, { ...createOptions(), retries: 2 }),
    );

    expect(requireInvocationError(result).error).toMatchObject({
      code: 'spawn_failed',
      retryable: false,
    });
    expect(result.attempts).toHaveLength(1);
  });

  it('decodes a 4096-byte stderr tail on a UTF-8 code-point boundary', async () => {
    const program = `process.stderr.write('€'.repeat(2000)); process.stdout.write(JSON.stringify({ protocol: '${request.protocol}', output: 'ok' }));`;
    const attempt = await runCliAgent(createInlineTarget(program), request, createOptions());
    const tail = attempt.diagnostics.stderrExcerpt;
    const stderrExcerpt = tail === undefined ? '' : markCut(tail);

    expect(attempt.status).toBe('ok');
    expect(stderrExcerpt).not.toContain('\uFFFD');
    expect(Buffer.byteLength(stderrExcerpt)).toBeLessThanOrEqual(4096);
    expect(stderrExcerpt).toMatch(/^\[stderr truncated\]\n€/u);
  });

  it('joins child cleanup on fiber interruption without interrupting a sibling attempt', async () => {
    await withHeartbeatFile(async (heartbeatFile) => {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const victim = yield* Effect.forkChild(
            invokeCliAgent(
              createInlineTarget(
                `const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.appendFileSync(process.env.ORPHAN_HEARTBEAT_FILE, 'PID ' + process.pid + ' '); setInterval(() => fs.appendFileSync(process.env.ORPHAN_HEARTBEAT_FILE, 'tick '), 30); setTimeout(() => process.exit(0), 60_000);`,
              ),
              request,
              createOptions({
                terminationGraceMs: 100,
                env: createEnvironment({ ORPHAN_HEARTBEAT_FILE: heartbeatFile }),
              }),
            ),
          );

          const sibling = yield* Effect.forkChild(
            invokeCliAgent(
              createInlineTarget(
                `setTimeout(() => process.stdout.write(JSON.stringify({ output: 'sibling' })), 500);`,
              ),
              request,
              createOptions(),
            ),
          );

          const contents = yield* Effect.tryPromise(() => readHeartbeat(heartbeatFile));
          yield* Fiber.interrupt(victim);

          return {
            contents,
            victim: yield* Fiber.await(victim),
            sibling: yield* Fiber.join(sibling),
          };
        }),
      );

      expect(Exit.isFailure(result.victim)).toBe(true);

      if (Exit.isFailure(result.victim))
        expect(Cause.hasInterrupts(result.victim.cause)).toBe(true);
      expect(result.sibling).toMatchObject({ status: 'ok', raw: { output: 'sibling' } });
      await expectHeartbeatStopped(heartbeatFile);
      expect(await waitForMissingProcessError(parseStderrProcessId(result.contents))).toMatchObject(
        { code: 'ESRCH' },
      );
    });
  });

  it('joins the first-output snapshot and sweeps an escaped descendant after normal root close', async () => {
    await withHeartbeatFile(async (heartbeatFile) => {
      const snapshotFile = `${heartbeatFile}.snapshot`;
      const observe = processTree.observeProcessSnapshot;
      const receipts: processTree.ProcessSnapshot[] = [];

      const observation = vi
        .spyOn(processTree, 'observeProcessSnapshot')
        .mockImplementation((processId, termination) =>
          observe(processId, termination).pipe(
            Effect.tap((snapshot) =>
              Effect.promise(() => {
                receipts.push(snapshot);

                return writeFile(snapshotFile, 'observed');
              }),
            ),
          ),
        )
        .mockImplementationOnce(() => Effect.succeed({ identities: [], available: true }));

      const program = `
        const fs = require('node:fs');
        const { spawn } = require('node:child_process');
        const file = process.env.ORPHAN_HEARTBEAT_FILE;
        const code = "const fs = require('node:fs'); const file = process.argv[1]; fs.appendFileSync(file, 'PID ' + process.pid + ' '); setInterval(() => fs.appendFileSync(file, 'tick '), 30); setTimeout(() => process.exit(0), 60_000);";
        const child = spawn(process.execPath, ['-e', code, file], { detached: true, stdio: 'ignore' });
        child.unref();
        const heartbeat = setInterval(() => {
          if (!fs.existsSync(file)) return;
          clearInterval(heartbeat);
          process.stdout.write(JSON.stringify({ protocol: 'attest.agent-invocation', output: 'normal' }));
          const snapshot = setInterval(() => {
            if (!fs.existsSync(process.env.SNAPSHOT_FILE)) return;
            clearInterval(snapshot);
          }, 25);
        }, 25);
        process.stdin.resume();
        setTimeout(() => process.exit(0), 60_000).unref();
      `;

      try {
        const attempt = await runCliAgent(
          createInlineTarget(program),
          request,
          createOptions({
            timeoutMs: 15_000,
            terminationGraceMs: 100,
            env: createEnvironment({
              ORPHAN_HEARTBEAT_FILE: heartbeatFile,
              SNAPSHOT_FILE: snapshotFile,
            }),
          }),
        );

        expect(attempt).toMatchObject({ status: 'ok', raw: { output: 'normal' } });
        expect(observation).toHaveBeenCalledTimes(2);
        expect(attempt.diagnostics.unreapedProcessIds).toBeUndefined();
        const processId = parseHeartbeatProcessId(await readHeartbeat(heartbeatFile));
        expect(receipts[0]?.available).toBe(true);
        expect(receipts[0]?.identities.map((identity) => identity.processId)).toContain(processId);
        await expectHeartbeatStopped(heartbeatFile);
        expect(await waitForMissingProcessError(processId)).toMatchObject({ code: 'ESRCH' });
      } finally {
        observation.mockRestore();
      }
    });
  }, 30_000);

  it.runIf(process.platform === 'darwin')(
    'joins slow macOS snapshots after CLI close without repeating either observation',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'attest-slow-ps-'));
      const log = join(directory, 'observations');

      try {
        // This process has no descendants. Delay the empty observation past the usual two seconds.
        await writeFile(
          join(directory, 'ps'),
          `#!/bin/sh
echo $$ >> "${log}"
exec /bin/sleep 2.25
`,
          { mode: 0o755 },
        );
        vi.stubEnv('PATH', directory);

        const attempt = await runCliAgent(
          createInlineTarget(
            `console.log(JSON.stringify({protocol: '${request.protocol}', output: 'done'}))`,
          ),
          request,
          createOptions(),
        );

        expect(attempt).toMatchObject({ status: 'ok', raw: { output: 'done' } });
        expect((await readFile(log, 'utf8')).trim().split('\n')).toHaveLength(2);
      } finally {
        vi.unstubAllEnvs();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('fails directory setup through the closed infrastructure channel', async () => {
    const exit = await Effect.runPromiseExit(
      invokeCliAgent(
        createCanonicalTarget('happy'),
        request,
        createOptions({ workingDirectory: CANONICAL_AGENT_PATH }),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);

    if (Exit.isFailure(exit)) {
      expect(Cause.hasDies(exit.cause)).toBe(false);
      const failure = exit.cause.reasons.find((reason) => reason._tag === 'Fail');
      expect(failure?._tag).toBe('Fail');

      if (failure?._tag === 'Fail') {
        expect(failure.error._tag).toBe('CliInfrastructureError');

        if (failure.error._tag === 'CliInfrastructureError')
          expect(failure.error.operation).toBe('create_directory');
      }
    }
  });
});

it.each([
  { stdout: 'invalid JSON', status: 'invocation_error' },
  { stdout: '{"output":"done"}', status: 'ok' },
])(
  'retains $status attempt evidence and prohibits retry when descendant observations are unavailable',
  async ({ stdout, status }) => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-unavailable-ps-'));
    const pidFile = join(directory, 'owned-pids');
    await writeFile(join(directory, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });
    await writeFile(pidFile, '');

    const program = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60_000)'], { detached: true, stdio: 'ignore' });
    fs.appendFileSync(${JSON.stringify(pidFile)}, child.pid + '\\n');
    child.unref();
    setTimeout(() => process.stdout.write(${JSON.stringify(stdout)}), 150);
  `;

    try {
      vi.stubEnv('PATH', directory);

      const exit = await Effect.runPromiseExit(
        invokeAgent(createInlineTarget(program), request, {
          ...createOptions({
            workingDirectory: directory,
            terminationGraceMs: 0,
            env: { PATH: directory },
          }),
          retries: 1,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);

      if (Exit.isFailure(exit)) {
        const failure = exit.cause.reasons.find((reason) => reason._tag === 'Fail');
        expect(failure).toMatchObject({
          error: {
            _tag: 'CliCleanupError',
            attempt:
              status === 'ok'
                ? { status, raw: { output: 'done' } }
                : { status, error: { code: 'invalid_envelope' } },
          },
        });
      }

      const pids = (await readFile(pidFile, 'utf8')).trim().split('\n').filter(Boolean).map(Number);
      expect(pids).toHaveLength(1);
      expect(() => process.kill(pids[0]!, 0)).not.toThrow();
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
  },
);
