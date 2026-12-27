import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Effect from 'effect/Effect';
import { AttestCliError } from '../errors/cli-error.js';
import { cliResultSchema, isString, parseWithSchemaSync } from '@attest/contracts';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../run-cli.js';
import {
  createFixtureProject,
  nonInteractive,
  runJson,
  temporaryDirectory,
} from './support/cli-test-support.js';

describe('native command cancellation', () => {
  it('repairs dead owners before cancelling the newest live run', async () => {
    const root = await createFixtureProject();
    const home = await temporaryDirectory('attest-cancel-latest-home-');
    const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
    const env = { ...process.env, ATTEST_HOME: home };
    const started = join(root, 'started');
    await mkdir(join(root, 'src'));
    await mkdir(started);
    await writeFile(
      join(root, 'src/agent.mjs'),
      `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const { run_id } = JSON.parse(readFileSync(0, 'utf8'));
writeFileSync(join(${JSON.stringify(started)}, run_id), String(process.pid));
await new Promise((resolve) => setTimeout(resolve, 45_000));`,
    );

    const invoke = (args: string[]) => {
      const child = spawn(process.execPath, [cli, ...args], { cwd: root, env, stdio: 'pipe' });
      child.stdin.end();
      let output = '';
      let errors = '';
      child.stdout.setEncoding('utf8').on('data', (data: string) => {
        output += data;
      });
      child.stderr.setEncoding('utf8').on('data', (data: string) => {
        errors += data;
      });

      const closed = new Promise<{ code: number | null; output: string; errors: string }>(
        (resolve) => child.once('close', (code) => resolve({ code, output, errors })),
      );

      return { child, closed };
    };

    const children: ReturnType<typeof invoke>[] = [];
    const runIds: string[] = [];

    try {
      for (let index = 0; index < 3; index++) {
        const run = invoke(['eval', 'run', 'refund', '--output', 'jsonl']);
        children.push(run);
        runIds.push(
          await vi.waitFor(
            async () => {
              const id = (await readdir(started)).find((file) => !runIds.includes(file));

              if (id === undefined) throw new Error('Waiting for a new run to start.');

              return id;
            },
            { timeout: 10_000 },
          ),
        );
      }

      const [live, ...dead] = children;

      for (const run of dead) {
        run.child.kill('SIGKILL');
        await run.closed;
      }

      const cancel = invoke(['eval', 'cancel', 'latest', '--output', 'json']);
      children.push(cancel);
      const result = await cancel.closed;
      expect(result.code).toBe(0);
      expect(JSON.parse(result.output)).toMatchObject({
        result: { run_id: runIds[0], status: 'cancellation_requested' },
      });
      expect(result.errors).toContain(`Marked run ${runIds[2]} failed (interrupted).`);
      expect(result.errors).toContain(`Marked run ${runIds[1]} failed (interrupted).`);
      expect((await live?.closed)?.code).toBe(130);

      for (const id of runIds.slice(1)) {
        const shown = await runJson(root, ['show', 'run', id]);
        expect(shown.document).toMatchObject({
          result: { resource: { status: 'failed', reason: { code: 'interrupted' } } },
        });
      }

      const fallback = await runJson(root, ['eval', 'cancel', 'latest']);
      expect(fallback.document).toMatchObject({
        result: { run_id: runIds[2], status: 'already_terminal' },
      });
    } finally {
      for (const run of children) run.child.kill('SIGKILL');

      for (const file of await readdir(started)) {
        const pid = Number(await readFile(join(started, file), 'utf8'));

        if (!Number.isSafeInteger(pid) || pid < 1) continue;

        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          expect(error).toHaveProperty('code', 'ESRCH');
        }
      }

      await Promise.all(children.map(({ closed }) => closed));
    }
  }, 40_000);

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
    'preserves web failures after %s while joining shutdown',
    async (signal) => {
      const directory = await createFixtureProject();
      const lines: string[] = [];
      const errors: string[] = [];
      let handled = false;

      const exitCode = await runCli(['web', '--no-open', '--port', '0'], {
        workingDirectory: directory,
        interaction: nonInteractive(),
        io: {
          error: (line) => errors.push(line),
          output: (line) => {
            if (line.startsWith('Attest web:')) {
              handled = process.emit(signal);
              throw new AttestCliError('cli_usage', 'Readiness failed after signal.');
            }

            lines.push(line);
          },
        },
      });

      expect(handled).toBe(true);
      expect(exitCode).toBe(2);
      expect(lines).toEqual([]);
      expect(errors).toEqual([expect.stringContaining('Readiness failed after signal.')]);
    },
  );

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
    'joins resources before publishing %s cancellation',
    async (signal) => {
      const listeners = {
        int: process.listeners('SIGINT'),
        term: process.listeners('SIGTERM'),
        hup: process.listeners('SIGHUP'),
      };

      const lines: string[] = [];
      let released = false;
      let publishedBeforeRelease = false;
      let admitted = 0;

      const exitCode = await runCli(['cloud', 'project', 'list', '--output', 'json'], {
        interaction: nonInteractive(),
        io: {
          error: () => {},
          output: (line) => {
            publishedBeforeRelease = !released;
            lines.push(line);
          },
        },
        services: {
          cloud: {
            authenticatedCloudClient: () =>
              Effect.scoped(
                Effect.gen(function* () {
                  yield* Effect.acquireRelease(
                    Effect.sync(() => {
                      admitted += 1;
                      queueMicrotask(() => process.emit(signal));
                    }),
                    () =>
                      Effect.promise(async () => {
                        await new Promise<void>((resolve) => setTimeout(resolve, 5));
                        released = true;
                      }),
                  );

                  return yield* Effect.never;
                }),
              ),
          },
        },
      });

      expect(exitCode).toBe(130);
      expect(admitted).toBe(1);
      expect(released).toBe(true);
      expect(publishedBeforeRelease).toBe(false);
      expect(lines).toHaveLength(1);
      expect(parseWithSchemaSync(cliResultSchema, JSON.parse(lines[0]!))).toMatchObject({
        ok: false,
        error: { code: 'cancelled' },
      });
      expect(process.listeners('SIGINT')).toEqual(listeners.int);
      expect(process.listeners('SIGTERM')).toEqual(listeners.term);
      expect(process.listeners('SIGHUP')).toEqual(listeners.hup);
    },
  );
});

it('names an explicitly requested busy web port and suggests a free port', async () => {
  const directory = await createFixtureProject();
  const listener = createServer().listen(0, '127.0.0.1');
  const errors: string[] = [];

  try {
    await once(listener, 'listening');
    const address = listener.address();

    if (address === null || isString(address)) throw new Error('Expected a TCP port.');

    const code = await runCli(['web', '--no-open', '--port', String(address.port)], {
      workingDirectory: directory,
      interaction: nonInteractive(),
      io: { error: (line) => errors.push(line), output: () => {} },
    });

    expect(code).toBe(4);
    expect(errors.join(' ')).toContain(`Port ${address.port} is already in use.`);
    expect(errors.join(' ')).toContain('--port 0');
  } finally {
    listener.close();
  }
});
