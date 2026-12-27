import { valueFromExit } from '../../../internal/effect-exit.js';
import * as Effect from 'effect/Effect';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  AGENT_RESOURCE_SCHEMA_ID,
  METRIC_RESOURCE_SCHEMA_ID,
  type AgentResource,
  type MetricResource,
} from '@attest/contracts';

import { createRunSecrets } from '../eval-secrets.js';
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

const agent = (id: string): Omit<AgentResource, 'transport'> => ({
  schema: AGENT_RESOURCE_SCHEMA_ID,
  id,
  name: id,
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

test('lists every value bound to a run, whatever else of its agents and metrics is broken', async () => {
  vi.stubEnv('SHOP_LOGIN', 'agent-value-1');
  vi.stubEnv('WRITER_LOGIN', 'writer-value-2');
  vi.stubEnv('CHECK_LOGIN', 'exec-value-3');
  vi.stubEnv('GRADE_LOGIN', 'http-value-4');
  vi.stubEnv('START_LOGIN', 'start-value-5');

  const missing = { from_env: 'NOT_SET_ANYWHERE' };

  const shop: AgentResource = {
    ...agent('shop'),
    transport: {
      kind: 'native_cli',
      lifecycle: 'per_case',
      argv: ['node', 'agent.mjs', 'marked-value-6'],
      cwd: 'no-such-folder',
      env: { FIRST: missing, LOGIN: { from_env: 'SHOP_LOGIN' } },
    },
    redaction: { argv_positions: [2] },
  };

  const customer: AgentResource = {
    ...agent('customer'),
    transport: {
      kind: 'background_cli',
      lifecycle: 'per_run',
      stop_timeout_ms: 1_000,
      start_argv: ['node', 'server.mjs'],
      env: { FIRST: missing },
      readiness: { kind: 'http', url: 'http://127.0.0.1:1/' },
      invoke: {
        url: 'http://127.0.0.1:1/',
        method: 'POST',
        headers: {
          'X-First': missing,
          Authorization: { from_env: 'WRITER_LOGIN', scheme: 'Bearer' },
        },
      },
      shutdown: {
        url: 'http://127.0.0.1:1/stop',
        method: 'POST',
        query: { key: { from_env: 'START_LOGIN' } },
      },
      extraction: { result_pointer: '/answer' },
    },
  };

  const cases = [
    {
      agent: shop,
      turnWriter: { agent: customer },
      metrics: [
        metric('check', {
          kind: 'exec',
          argv: ['node', 'check.mjs'],
          env: { FIRST: missing, LOGIN: { from_env: 'CHECK_LOGIN' } },
        }),
      ],
      storyMetrics: [
        [
          metric('grade', {
            kind: 'http',
            request: {
              url: 'https://grade.test',
              method: 'POST',
              headers: { 'X-First': missing, 'X-Login': { from_env: 'GRADE_LOGIN' } },
            },
            extraction: { score_pointer: '/score', pass_pointer: '/pass' },
          }),
        ],
      ],
    },
  ];

  const secrets = await runNative(createRunSecrets(cases, process.cwd()));

  expect(secrets).toEqual(
    expect.arrayContaining([
      'agent-value-1',
      'writer-value-2',
      'exec-value-3',
      'http-value-4',
      'start-value-5',
      'marked-value-6',
    ]),
  );
});

test('lists a value from a file that other users can open, and reads it again on each use', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'attest-run-secrets-')));
  temporaryDirectories.push(root);
  const file = join(root, 'grade.key');
  await writeFile(file, 'first-value-1', { mode: 0o644 });

  const grade = metric('grade', {
    kind: 'exec',
    argv: ['node', 'grade.mjs'],
    env: { KEY: { from_file: 'grade.key' } },
  });

  const shop: AgentResource = {
    ...agent('shop'),
    transport: { kind: 'native_cli', lifecycle: 'per_case', argv: ['node', 'agent.mjs'] },
  };

  const secrets = createRunSecrets([{ agent: shop, metrics: [grade] }], root);

  expect(await runNative(secrets)).toContain('first-value-1');
  await writeFile(file, 'second-value-2');
  expect(await runNative(secrets)).toContain('second-value-2');
});

/** Executes native test operations without converting production owners back to Promises. */
const runNative = async <A, E extends Error>(operation: Effect.Effect<A, E>) =>
  valueFromExit(await Effect.runPromiseExit(operation));
