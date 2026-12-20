import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  findDescendantRows,
  ProcessTableSampler,
  type ProcessTableObservation,
} from '../process-table.js';
import { listDescendantProcesses } from '../process-tree.js';

const FAKE_ROOT = 4242;

/**
 * Fake `ps`: logs each spawn, then after a delay prints one child of FAKE_ROOT whose pid is the
 * fake scan's own pid, so every observation names the scan it came from.
 */
const FAKE_SCAN = `echo $$ >> "$1"; sleep 0.4; echo "$$ ${String(FAKE_ROOT)} Thu Aug  6 19:00:00 2026"`;

/** Returns the pid of the scan an observation came from, or undefined when it has no table. */
const scanOf = (observation: ProcessTableObservation): number | undefined =>
  observation._tag === 'Observed'
    ? findDescendantRows(observation.table, [FAKE_ROOT])[0]?.processId
    : undefined;

describe('ProcessTableSampler', () => {
  let directory = '';
  let log = '';
  let sampler: ProcessTableSampler;

  const countScans = async (): Promise<number> =>
    (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'attest-sampler-'));
    log = join(directory, 'scans');
    sampler = new ProcessTableSampler(['/bin/sh', '-c', FAKE_SCAN, 'fake-ps', log]);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('starts two scans at once, then shares one pending scan among later requests', async () => {
    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          Effect.all([sampler.observe(), sampler.observe()], { concurrency: 'unbounded' }),
        );

        // Let both slots fill, so the next requests arrive while those scans run.
        yield* Effect.sleep(50);

        const pending = yield* Effect.forkChild(
          Effect.all([sampler.observe(), sampler.observe(), sampler.observe()], {
            concurrency: 'unbounded',
          }),
        );

        return { running: yield* Fiber.join(running), pending: yield* Fiber.join(pending) };
      }),
    );

    const [first, second] = results.running.map(scanOf);
    const pending = results.pending.map(scanOf);

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    // The pending requests share one scan and never join one spawned before they asked.
    expect(new Set(pending).size).toBe(1);
    expect([first, second]).not.toContain(pending[0]);
    expect(await countScans()).toBe(3);
  });

  it('resolves a queued request at once when its root exits before its scan spawns', async () => {
    const rootExited = Deferred.makeUnsafe<void>();

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        // The shortcut needs one table first, proving ps works on this host.
        yield* sampler.observe();

        const first = yield* Effect.forkChild(
          Effect.all([sampler.observe(), sampler.observe()], { concurrency: 'unbounded' }),
        );

        yield* Effect.sleep(50);
        const queued = yield* Effect.forkChild(sampler.observe({ rootExited }));
        yield* Effect.sleep(50);
        yield* Deferred.succeed(rootExited, undefined);
        const queuedResult = yield* Fiber.join(queued);
        // The queued request must not wait for the running scan to finish.
        const firstStillRunning = first.pollUnsafe() === undefined;

        return { queuedResult, firstStillRunning, firstResult: yield* Fiber.join(first) };
      }),
    );

    expect(results.queuedResult).toEqual({ _tag: 'RootExited' });
    expect(results.firstStillRunning).toBe(true);
    expect(results.firstResult.map(scanOf)).not.toContain(undefined);
    // No waiter was left for the pending scan, so it never spawned: one warm-up plus two slots.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await countScans()).toBe(3);
  });
});

it('reports an exited root as an available observation with no descendants', async () => {
  const rootExited = Deferred.makeUnsafe<void>();
  Deferred.doneUnsafe(rootExited, Effect.void);
  // One real scan proves ps works, which the exited-root shortcut requires.
  await Effect.runPromise(listDescendantProcesses(process.pid));

  // Unavailable would turn a successful attempt into a cleanup failure; exited means empty.
  await expect(
    Effect.runPromise(listDescendantProcesses(process.pid, { rootExited })),
  ).resolves.toEqual({ identities: [], available: true });
});
