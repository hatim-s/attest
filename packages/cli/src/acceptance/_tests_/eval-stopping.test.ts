import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';

import { parseWithSchemaSync, projectManifestSchema } from '@attest/contracts';
import {
  createFixtureProject,
  runJson,
  temporaryDirectory,
} from '../../_tests_/support/cli-test-support.js';

const entry = fileURLToPath(new URL('../../../dist/cli.js', import.meta.url));

/** Waits for the built CLI to exit and bounds cleanup if the fixture cannot proceed. */
const waitForExit = async (child: ChildProcessWithoutNullStreams) => {
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 20_000);

  try {
    const result: [number | null, string | null] = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve([code, signal]));
    });

    return result;
  } finally {
    clearTimeout(watchdog);
  }
};

/** Checks the concrete PIDs written by this test and treats zombies as stopped. */
const running = (pid: number): boolean => {
  try {
    const state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();

    return state !== '' && !state.startsWith('Z');
  } catch {
    return false;
  }
};

it.each(['bun', 'node'])(
  'cancels a JSONL run when %s loses its stdout pipe',
  async (runtime) => {
    const root = await createFixtureProject();
    const home = await temporaryDirectory('attest-stdout-home-');
    const release = join(root, 'release');
    await mkdir(join(root, 'src'));
    await writeFile(
      join(root, 'src', 'agent.mjs'),
      `
    import { existsSync } from 'node:fs';
    import { setTimeout as pause } from 'node:timers/promises';
    for await (const chunk of process.stdin) {}
    while (!existsSync(${JSON.stringify(release)})) await pause(20);
    process.stdout.write(JSON.stringify({protocol: 'attest.agent-invocation', output: 'expected'}));
  `,
    );

    const child = spawn(runtime, [entry, 'eval', 'run', 'refund', '--output', 'jsonl'], {
      cwd: root,
      env: { ...process.env, ATTEST_HOME: home },
      stdio: 'pipe',
    });

    const exited = waitForExit(child);
    let errors = '';
    child.stderr.on('data', (chunk: Buffer) => {
      errors += chunk.toString();
    });

    try {
      await once(child.stdout, 'data');
      child.stdout.destroy();
      await writeFile(release, '');
      expect(await exited).toEqual([130, null]);
      expect(errors).toBe('');

      const stored = await runJson(root, ['show', 'run', 'latest']);
      expect(stored.document).toMatchObject({
        ok: true,
        result: { resource: { status: 'cancelled' } },
      });
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
  },
  25_000,
);

it('force-stops a run hook group after its leader exits on the second Ctrl+C', async () => {
  const root = await createFixtureProject();
  const home = await temporaryDirectory('attest-force-home-');
  const manifestPath = join(root, 'attest.project.json');
  const receipt = join(root, 'hook-pids');

  const manifest = parseWithSchemaSync(
    projectManifestSchema,
    JSON.parse(await readFile(manifestPath, 'utf8')),
  );

  await writeFile(
    manifestPath,
    JSON.stringify({
      ...manifest,
      defaults: {
        eval: {
          hooks: {
            after_run: {
              argv: [
                '/bin/sh',
                '-c',
                'sleep 120 & printf "%s %s\\n" "$$" "$!" > "$1"',
                'attest-hook',
                receipt,
              ],
              timeout_ms: 30_000,
            },
          },
        },
      },
    }),
  );
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'agent.mjs'), 'setInterval(() => {}, 100);');

  const child = spawn('node', [entry, 'eval', 'run', 'refund', '--output', 'jsonl'], {
    cwd: root,
    env: { ...process.env, ATTEST_HOME: home },
    stdio: 'pipe',
  });

  const exited = waitForExit(child);
  const started = once(child.stdout, 'data');
  child.stdout.resume();
  let errors = '';
  let survivor: number | undefined;
  child.stderr.on('data', (chunk: Buffer) => {
    errors += chunk.toString();
  });

  try {
    await started;
    child.kill('SIGINT');

    await vi.waitFor(
      async () => {
        const [leaderPid, helperPid] = (await readFile(receipt, 'utf8'))
          .trim()
          .split(' ')
          .map(Number);

        if (leaderPid === undefined || helperPid === undefined)
          throw new Error('Missing hook PIDs.');

        survivor = helperPid;
        expect(running(leaderPid)).toBe(false);
        expect(running(helperPid)).toBe(true);
        expect(errors).toContain('Press Ctrl+C again to stop now.');
      },
      { timeout: 10_000, interval: 80 },
    );

    child.kill('SIGINT');
    expect(await exited).toEqual([130, null]);
    expect(running(survivor ?? 0)).toBe(false);

    const stored = await runJson(root, ['show', 'run', 'latest']);
    expect(stored.document).toMatchObject({
      ok: true,
      result: { resource: { status: 'cancelled' } },
    });
  } finally {
    child.kill('SIGKILL');

    if (survivor !== undefined && running(survivor)) process.kill(survivor, 'SIGKILL');

    await exited;
  }
}, 25_000);
