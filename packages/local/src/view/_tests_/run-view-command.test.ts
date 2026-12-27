import * as Fiber from 'effect/Fiber';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Exit from 'effect/Exit';
import { StoreCleanup } from '../../store/internal/store-effect.js';
import { valueFromExit } from '../../internal/effect-exit.js';
import * as Effect from 'effect/Effect';
import { parseWithSchemaSync } from '@attest/contracts';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
import { Kysely } from 'kysely';

import { projectListSchema } from '@attest/api/contract';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { LocalError } from '../../errors/index.js';
import { writeProjectManifest } from '../../project/_tests_/write-project-manifest.js';
import { openTestStore } from '../../store/_tests_/b1-fixture.js';
import { runViewCommand } from '../run-view-command.js';

const directories: string[] = [];

const temporaryDirectory = async (prefix: string): Promise<string> => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), prefix));
  directories.push(directory);

  return directory;
};

const projectDirectory = async (prefix: string): Promise<string> => {
  const directory = await temporaryDirectory(prefix);
  await writeProjectManifest(directory);

  return directory;
};

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map(async (directory) => rm(directory, { recursive: true })),
  );
});

describe('runViewCommand', () => {
  it('serves the working directory as one project and closes gracefully when aborted', async () => {
    const directory = await projectDirectory('attest-view-command-');
    const abortController = new AbortController();

    const server = await Effect.runPromiseExit(
      runViewCommand({
        scope: { kind: 'store' },
        workingDirectory: directory,
        signal: abortController.signal,
        onReady: async ({ origin }) => {
          const projects = parseWithSchemaSync(
            projectListSchema,
            await fetch(`${origin}/api/projects`).then((response) => response.json()),
          );

          expect(projects.items).toHaveLength(1);

          const [runsResponse, dashboardResponse] = await Promise.all([
            fetch(`${origin}/api/projects/${projects.items[0]?.key ?? ''}/runs`),
            fetch(origin),
          ]);

          expect(runsResponse.status).toBe(200);
          expect(await dashboardResponse.text()).toContain('<div id="root"></div>');
          abortController.abort();
        },
      }),
    ).then(valueFromExit);

    await expect(Effect.runPromiseExit(server.closed).then(valueFromExit)).resolves.toBeUndefined();
  });

  it('closes the listener when aborted during a pending readiness callback', async () => {
    const directory = await projectDirectory('attest-view-ready-abort-');
    const controller = new AbortController();
    let origin = '';

    const operation = Effect.runPromiseExit(
      runViewCommand({
        scope: { kind: 'store' },
        workingDirectory: directory,
        signal: controller.signal,
        onReady: async (server) => {
          origin = server.origin;
          controller.abort();
          await Effect.runPromiseExit(server.closed);
          await expect(fetch(origin)).rejects.toThrow();
        },
      }),
    ).then(valueFromExit);

    const server = await operation;
    await Effect.runPromiseExit(server.closed).then(valueFromExit);
    await expect(fetch(origin)).rejects.toThrow();
  });

  it.each([
    [undefined, true],
    ['.attest/runs.db', true],
    ['elsewhere/runs.db', false],
  ])('with --store %s, offers run control: %s', async (storePath, control) => {
    const directory = await projectDirectory('attest-view-control-');
    const abortController = new AbortController();
    let dashboard = '';

    if (storePath !== undefined) {
      const path = join(directory, storePath);
      await mkdir(dirname(path), { recursive: true });
      await (await openTestStore(path)).close();
    }

    await Effect.runPromiseExit(
      runViewCommand({
        scope: { kind: 'store', storePath },
        workingDirectory: directory,
        signal: abortController.signal,
        onReady: async ({ origin }) => {
          dashboard = await fetch(origin).then((response) => response.text());
          abortController.abort();
        },
      }),
    ).then(valueFromExit);

    // Runs the CLI starts are recorded in `.attest/runs.db`, so only that store can show them.
    expect(/"capabilities":\{"control":(true|false)\}/.exec(dashboard)?.[1]).toBe(String(control));
  });

  it('creates no store outside a project or at a missing explicit path', async () => {
    const directory = await temporaryDirectory('attest-view-no-project-');

    const open = (storePath?: string) =>
      Effect.runPromiseExit(
        runViewCommand({ scope: { kind: 'store', storePath }, workingDirectory: directory }),
      ).then(valueFromExit);

    await expect(open()).rejects.toMatchObject({ code: 'project_not_found' });
    await expect(open('missing/runs.db')).rejects.toMatchObject({ code: 'resource_not_found' });
    expect(await readdir(directory)).toEqual([]);
  });

  it('rejects a malformed registry before the server starts', async () => {
    const home = await temporaryDirectory('attest-view-home-');
    const registryPath = join(home, 'projects.json');
    await writeFile(registryPath, '{', { mode: 0o600 });
    const abortController = new AbortController();
    let started = false;

    await expect(
      Effect.runPromiseExit(
        runViewCommand({
          scope: { kind: 'registry', registryPath },
          workingDirectory: home,
          signal: abortController.signal,
          onReady: () => {
            started = true;
            abortController.abort();
          },
        }),
      ).then(valueFromExit),
    ).rejects.toMatchObject({ code: 'registry_invalid' });
    expect(started).toBe(false);
  });
  it('closes the listener and preserves an onReady failure', async () => {
    const directory = await projectDirectory('attest-view-onready-');
    const primary = new Error('onReady failed');
    let origin = '';
    await expect(
      Effect.runPromiseExit(
        runViewCommand({
          scope: { kind: 'store' },
          workingDirectory: directory,
          onReady: (server) => {
            origin = server.origin;
            throw primary;
          },
        }),
      ).then(valueFromExit),
    ).rejects.toMatchObject({ cause: primary });
    await expect(fetch(origin)).rejects.toThrow();
  });

  it('keeps an embedder LocalError from onReady as the typed failure', async () => {
    const directory = await projectDirectory('attest-view-onready-local-');
    const primary = new LocalError('project_changed', 'Embedder refused the dashboard.');

    const exit = await Effect.runPromiseExit(
      runViewCommand({
        scope: { kind: 'store' },
        workingDirectory: directory,
        onReady: () => Promise.reject(primary),
      }),
    );

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(primary);
  });

  it('chooses a free port when the default is busy', async () => {
    const directory = await projectDirectory('attest-view-fallback-');
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
    // SAFETY: The blocker has already bound its loopback TCP socket.
    const { port } = blocker.address() as AddressInfo;
    const controller = new AbortController();
    let origin: string | undefined;

    const server = await Effect.runPromiseExit(
      runViewCommand({
        scope: { kind: 'store' },
        workingDirectory: directory,
        port,
        allowPortFallback: true,
        signal: controller.signal,
        onReady: async (ready) => {
          origin = ready.origin;
          const response = await fetch(origin);
          expect(response.ok).toBe(true);
          await response.text();
          controller.abort();
        },
      }),
    ).then(valueFromExit);

    expect(origin).toBeDefined();
    expect(Number(new URL(server.origin).port)).not.toBe(port);
    await Effect.runPromiseExit(server.closed).then(valueFromExit);
  });

  it('preserves a listen failure and its store release diagnostic', async () => {
    const directory = await projectDirectory('attest-view-listen-');
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    // SAFETY: A completed TCP listen on a loopback host returns AddressInfo, never a pipe path.
    const address = blocker.address() as AddressInfo;
    const acknowledgement = new Error('store close acknowledgement lost');

    // Close the real database, then simulate the driver losing its release acknowledgement.
    const release = vi.spyOn(Kysely.prototype, 'destroy').mockImplementationOnce(async function (
      this: Kysely<unknown>,
    ) {
      release.mockRestore();
      await this.destroy();
      throw acknowledgement;
    });

    try {
      const outcome = await Effect.runPromiseExit(
        runViewCommand({
          scope: { kind: 'store' },
          workingDirectory: directory,
          port: address.port,
        }),
      );

      expect(Exit.isFailure(outcome)).toBe(true);

      if (Exit.isFailure(outcome)) {
        expect(outcome.cause.reasons[0]).toMatchObject({ error: { code: 'EADDRINUSE' } });
        const cleanup = Context.getOrUndefined(Cause.annotations(outcome.cause), StoreCleanup);
        expect(cleanup).toBeDefined();
        expect(cleanup?.reasons).toHaveLength(1);
        expect(cleanup?.reasons[0]).toMatchObject({
          error: {
            code: 'WRITE_FAILED',
            cause: { reasons: [{ error: { cause: acknowledgement } }] },
          },
        });
        expect(Cause.hasDies(outcome.cause)).toBe(false);
      }
    } finally {
      release.mockRestore();
      await new Promise<void>((resolve, reject) =>
        blocker.close((error) => (error === undefined ? resolve() : reject(error))),
      );
    }
  });
});

it('native interruption closes the listener before the view owner returns', async () => {
  const directory = await projectDirectory('attest-view-interrupt-');
  let origin = '';
  let enter = () => {};

  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });

  const fiber = Effect.runFork(
    runViewCommand({
      scope: { kind: 'store' },
      workingDirectory: directory,
      onReady: (server) => {
        origin = server.origin;
        enter();
      },
    }),
  );

  await entered;
  await Effect.runPromiseExit(Fiber.interrupt(fiber)).then(valueFromExit);
  const outcome = await Effect.runPromiseExit(Fiber.await(fiber)).then(valueFromExit);
  expect(Exit.isFailure(outcome)).toBe(true);

  if (Exit.isFailure(outcome)) expect(Cause.hasInterrupts(outcome.cause)).toBe(true);
  await expect(fetch(origin)).rejects.toThrow();
});

it('retains readiness failure even when the callback already closed the server', async () => {
  const directory = await projectDirectory('attest-view-closed-ready-');
  const primary = new Error('readiness failed after close');
  await expect(
    Effect.runPromiseExit(
      runViewCommand({
        scope: { kind: 'store' },
        workingDirectory: directory,
        onReady: async (server) => {
          await Effect.runPromiseExit(server.close()).then(valueFromExit);
          throw primary;
        },
      }),
    ).then(valueFromExit),
  ).rejects.toMatchObject({ cause: primary });
});
