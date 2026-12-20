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
 * Fake `ps`: logs each spawn, then after a delay prints one child of FAKE_ROOT whose pid encodes
 * the scan number (90001 for the first scan, 90002 for the second, and so on).
 */
const FAKE_SCAN = `echo scan >> "$1"; n=$(wc -l < "$1"); sleep 0.4; echo "$((90000 + n)) ${String(FAKE_ROOT)} Thu Aug  6 19:00:00 2026"`;

/** Returns the scan number an observation came from, or the observation tag when it has none. */
const scanNumber = (observation: ProcessTableObservation): number | string =>
  observation._tag === 'Observed'
    ? (findDescendantRows(observation.table, [FAKE_ROOT])[0]?.processId ?? 0) - 90000
    : observation._tag;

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

  it('shares one scan between queued requests and never joins a scan spawned earlier', async () => {
    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(sampler.observe());
        // Let the first scan start, so the next requests arrive while it runs.
        yield* Effect.sleep(50);

        const queued = yield* Effect.forkChild(
          Effect.all([sampler.observe(), sampler.observe(), sampler.observe()], {
            concurrency: 'unbounded',
          }),
        );

        return [yield* Fiber.join(first), ...(yield* Fiber.join(queued))];
      }),
    );

    expect(results.map(scanNumber)).toEqual([1, 2, 2, 2]);
    expect(await countScans()).toBe(2);
  });

  it('resolves a queued request at once when its root exits before its scan spawns', async () => {
    const rootExited = Deferred.makeUnsafe<void>();

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        // The shortcut needs one table first, proving ps works on this host.
        yield* sampler.observe();
        const first = yield* Effect.forkChild(sampler.observe());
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
    expect(scanNumber(results.firstResult)).toBe(2);
    // No waiter was left for the queued scan, so it never spawned.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await countScans()).toBe(2);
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
