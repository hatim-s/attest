import { valueFromExit } from '../../../internal/effect-exit.js';
import * as Effect from 'effect/Effect';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  AGENT_RESOURCE_SCHEMA_ID,
  METRIC_RESOURCE_SCHEMA_ID,
  type AgentResource,
  type MetricResource,
} from '@attest/contracts';

import { resolveRunSecrets } from '../eval-run-secrets.js';
import { runHookCommand } from '../hook-command.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();

  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

/** Treats a zombie as terminated while still detecting a running descendant. */
const isProcessRunning = (processId: number): boolean => {
  try {
    const state = execFileSync('ps', ['-o', 'stat=', '-p', String(processId)], {
      encoding: 'utf8',
    }).trim();

    return state.length > 0 && !state.startsWith('Z');
  } catch {
    return false;
  }
};

const agent = (id: string, variable: string): AgentResource => ({
  schema: AGENT_RESOURCE_SCHEMA_ID,
  id,
  name: id,
  transport: {
    kind: 'native_cli',
    lifecycle: 'per_case',
    argv: ['node', 'agent.mjs'],
    env: { LOGIN: { from_env: variable } },
  },
});

const metric = (id: string, definition: MetricResource['definition']) => ({
  id,
  metric: { schema: METRIC_RESOURCE_SCHEMA_ID, id, name: id, definition } satisfies MetricResource,
});

describe('eval hook commands', () => {
  test('kills a hook descendant when the deadline expires', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-hook-'));
    temporaryDirectories.push(directory);
    const childProcessIdPath = join(directory, 'child.pid');

    await expect(
      runNative(
        runHookCommand({
          command: {
            argv: [
              '/bin/sh',
              '-c',
              'sleep 30 & echo $! > "$1"; wait',
              'attest-hook',
              childProcessIdPath,
            ],
            timeout_ms: 3_000,
          },
          cwd: directory,
          env: { PATH: process.env.PATH ?? '' },
          phase: 'before_run',
          secrets: Effect.succeed([]),
          timeoutMs: 1_000,
        }),
      ),
    ).rejects.toThrow('Eval before_run hook timed out.');

    const childProcessId = Number(await readFile(childProcessIdPath, 'utf8'));
    expect(isProcessRunning(childProcessId)).toBe(false);
  });

  test('redacts long case hook stderr before keeping the newest bytes', async () => {
    await expect(
      runNative(
        runHookCommand({
          command: {
            argv: [
              process.execPath,
              '-e',
              "process.stderr.write('old '.repeat(2_000) + 'new diagnostic: ' + process.env.ATTEST_TEST_TOKEN + ' shop-login-77', () => process.exit(7))",
              'secret-argv',
            ],
          },
          cwd: process.cwd(),
          env: { PATH: process.env.PATH ?? '', ATTEST_TEST_TOKEN: 'secret-output' },
          phase: 'after_case',
          // Bound to an agent of the run under a name that does not look like a secret.
          secrets: Effect.succeed(['shop-login-77']),
          timeoutMs: 1_000,
        }),
      ),
    ).rejects.toThrow(
      /^Eval after_case hook exited with code 7\. Stderr: \[stderr truncated\]\n(?![\s\S]*(?:secret-output|shop-login-77))[\s\S]*new diagnostic: \[REDACTED\] \[REDACTED\]$/,
    );
  });
});

test('lists the values of every agent, turn writer and metric, and skips a missing one', async () => {
  vi.stubEnv('SHOP_LOGIN', 'agent-value-1');
  vi.stubEnv('WRITER_LOGIN', 'writer-value-2');
  vi.stubEnv('CHECK_LOGIN', 'exec-value-3');
  vi.stubEnv('GRADE_LOGIN', 'http-value-4');

  const cases = [
    {
      agent: agent('shop', 'SHOP_LOGIN'),
      turnWriter: { agent: agent('customer', 'WRITER_LOGIN') },
      metrics: [
        metric('check', {
          kind: 'exec',
          argv: ['node', 'check.mjs'],
          env: { LOGIN: { from_env: 'CHECK_LOGIN' } },
        }),
      ],
      storyMetrics: [
        [
          metric('grade', {
            kind: 'http',
            request: {
              url: 'https://grade.test',
              method: 'POST',
              headers: { 'X-Login': { from_env: 'GRADE_LOGIN' } },
            },
            extraction: { score_pointer: '/score', pass_pointer: '/pass' },
          }),
        ],
      ],
    },
    { agent: agent('broken', 'NOT_SET_ANYWHERE'), metrics: [] },
  ];

  const secrets = await runNative(resolveRunSecrets(cases, process.cwd()));

  expect(secrets).toEqual(
    expect.arrayContaining(['agent-value-1', 'writer-value-2', 'exec-value-3', 'http-value-4']),
  );
});

/** Executes native test operations without converting production owners back to Promises. */
const runNative = async <A, E extends Error>(operation: Effect.Effect<A, E>) =>
  valueFromExit(await Effect.runPromiseExit(operation));
