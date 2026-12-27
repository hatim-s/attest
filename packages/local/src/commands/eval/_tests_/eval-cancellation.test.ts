import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Cause from 'effect/Cause';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../../../store/_tests_/b1-fixture.js';
import { currentProcessOwner } from '../../../internal/process-presence.js';
import * as projectPath from '../../../project/project-path.js';
import { expect, test, vi } from 'vitest';
import { CancellationRegistry } from '../eval-cancellation-registry.js';
import {
  registerEvalRun,
  signalRegisteredEvalRun,
  unregisterEvalRun,
} from '../eval-cancellation.js';

/** Exercises real request files while keeping all PID and token identities owned by this test. */
test('fences stale cancellation requests and unregister against the replacement generation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tasdiq-cancel-generation-'));

  try {
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const registry = yield* CancellationRegistry;
          const first = yield* registerEvalRun(root, 'owned-run');
          const second = yield* registerEvalRun(root, 'owned-run');
          yield* Effect.promise(() =>
            writeFile(
              second.requestPath,
              JSON.stringify({ run_id: 'owned-run', token: first.record.token }),
            ),
          );
          yield* Effect.sleep(75);
          expect(second.signal.aborted).toBe(false);
          yield* unregisterEvalRun(first);
          expect(registry.size).toBe(1);
          const current = yield* Effect.promise(() => readFile(second.path, 'utf8'));
          expect(current).toContain(second.record.token);
          yield* Effect.promise(() =>
            writeFile(
              second.requestPath,
              JSON.stringify({ run_id: 'owned-run', token: second.record.token }),
            ),
          );
          yield* Effect.sleep(75);
          expect(second.signal.aborted).toBe(true);
          yield* unregisterEvalRun(second);
          expect(registry.size).toBe(0);
        }),
      ).pipe(Effect.provideService(CancellationRegistry, new Map())),
    );

    if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});

test('registry publication keeps the base message and relative path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tasdiq-registry-failure-'));

  try {
    const path = join(root, 'blocked.json');
    await mkdir(path);
    vi.spyOn(projectPath, 'prepareProjectFile').mockReturnValueOnce(Effect.succeed(path));

    const exit = await Effect.runPromiseExit(
      Effect.scoped(registerEvalRun(root, 'blocked')).pipe(
        Effect.provideService(CancellationRegistry, new Map()),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);

    if (!Exit.isFailure(exit)) throw new Error('Expected publication failure.');
    expect(Cause.squash(exit.cause)).toMatchObject({
      code: 'run_failed',
      message: 'Could not publish the eval cancellation registry.',
      details: { file: join('.tasdiq', 'eval-runs') },
    });
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});

test('distinguishes a dead registered owner from missing ownership', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tasdiq-cancel-dead-owner-'));

  try {
    const directory = join(root, '.tasdiq', 'eval-runs');
    const runId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, `${runId}.json`),
      JSON.stringify({
        ...(await run(currentProcessOwner())),
        run_id: runId,
        pid: 2_147_483_647,
        token: 'dead-owner',
      }),
    );

    const status = await run(
      signalRegisteredEvalRun(root, runId).pipe(
        Effect.provideService(CancellationRegistry, new Map()),
      ),
    );

    expect(status).toBe('owner_gone');
    expect(await readFile(join(directory, `${runId}.json`), 'utf8')).toContain('dead-owner');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
