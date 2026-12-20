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
 * Fake `ps`: logs each spawn, then after 1 s (long enough that later requests reliably arrive
 * while it runs, short enough to stay inside the 2 s scan bound) prints one child of FAKE_ROOT whose pid is the
 * fake scan's own pid, so every observation names the scan it came from.
 */
const FAKE_SCAN = `echo $$ >> "$1"; sleep 1; echo "$$ ${String(FAKE_ROOT)} Thu Aug  6 19:00:00 2026"`;

/** Fake `ps` that logs each spawn, runs for a while and then fails. */
const FAILING_SCAN = `echo $$ >> "$1"; sleep 1; exit 2`;

/** Returns the pid of the scan an observation came from, or undefined when it has no table. */
const scanOf = (observation: ProcessTableObservation): number | undefined =>
  observation._tag === 'Observed'
    ? findDescendantRows(observation.table, [FAKE_ROOT])[0]?.processId
    : undefined;

/** A deadline long enough for any fake scan in these tests. */
const soon = (): number => Date.now() + 5000;

/** Whether a pid still names a process this user can signal. */
const isAlive = (processId: number): boolean => {
  try {
    process.kill(processId, 0);

    return true;
  } catch {
    return false;
  }
};

describe('ProcessTableSampler', () => {
  let directory = '';
  let log = '';

  /** A sampler that runs `script` as its `ps`, logging each spawn's pid to `log`. */
  const samplerOf = (script: string): ProcessTableSampler =>
    new ProcessTableSampler(['/bin/sh', '-c', script, 'fake-ps', log]);

  /** Pids of every fake scan spawned so far, in spawn order. */
  const spawnedScans = async (): Promise<number[]> =>
    (await readFile(log, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map((line) => Number(line));

  /** Waits until `count` scans have logged their pid; spawning `sh` can be slow on a busy host. */
  const awaitSpawnedScans = (count: number): Effect.Effect<void> =>
    Effect.promise(async () => {
      while ((await spawnedScans()).length < count) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'attest-sampler-'));
    log = join(directory, 'scans');
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('starts two scans at once, then shares one pending scan among later requests', async () => {
    const sampler = samplerOf(FAKE_SCAN);

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          Effect.all(
            [sampler.observe({ deadline: soon() }), sampler.observe({ deadline: soon() })],
            { concurrency: 'unbounded' },
          ),
        );

        // Let both slots fill, so the next requests arrive while those scans run.
        yield* Effect.sleep(50);

        const pending = yield* Effect.forkChild(
          Effect.all(
            [1, 2, 3].map(() => sampler.observe({ deadline: soon() })),
            { concurrency: 'unbounded' },
          ),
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
    expect(await spawnedScans()).toHaveLength(3);
  });

  it('resolves a queued request at once when its root exits before its scan spawns', async () => {
    const sampler = samplerOf(FAKE_SCAN);
    const rootExited = Deferred.makeUnsafe<void>();

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        // The shortcut needs one table first, proving ps works on this host.
        yield* sampler.observe({ deadline: soon() });

        const running = yield* Effect.forkChild(
          Effect.all(
            [sampler.observe({ deadline: soon() }), sampler.observe({ deadline: soon() })],
            { concurrency: 'unbounded' },
          ),
        );

        yield* Effect.sleep(50);
        const queued = yield* Effect.forkChild(sampler.observe({ deadline: soon(), rootExited }));
        yield* Effect.sleep(50);
        yield* Deferred.succeed(rootExited, undefined);
        const queuedResult = yield* Fiber.join(queued);
        // The queued request must not wait for the running scans to finish.
        const stillRunning = running.pollUnsafe() === undefined;

        return { queuedResult, stillRunning, running: yield* Fiber.join(running) };
      }),
    );

    expect(results.queuedResult).toEqual({ _tag: 'RootExited' });
    expect(results.stillRunning).toBe(true);
    expect(results.running.map(scanOf)).not.toContain(undefined);
    // No waiter was left for the pending scan, so it never spawned: one warm-up plus two slots.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await spawnedScans()).toHaveLength(3);
  });

  it('waits for a real scan, and reports it unavailable, when ps has never produced a table', async () => {
    const sampler = samplerOf(FAILING_SCAN);
    const rootExited = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(rootExited, Effect.void);

    const exited = await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          Effect.all(
            [sampler.observe({ deadline: soon() }), sampler.observe({ deadline: soon() })],
            { concurrency: 'unbounded' },
          ),
        );

        yield* Effect.sleep(50);
        // The root has exited, but no scan has proved ps works, so this must not resolve empty.
        const result = yield* sampler.observe({ deadline: soon(), rootExited });
        yield* Fiber.join(running);

        return result;
      }),
    );

    expect(exited).toEqual({ _tag: 'Unavailable' });
    // The exited-root request ran the queued scan instead of skipping it.
    expect(await spawnedScans()).toHaveLength(3);
  });

  it('gives every waiter of a failed scan an unavailable observation', async () => {
    const sampler = samplerOf(FAILING_SCAN);

    const results = await Effect.runPromise(
      Effect.all(
        [1, 2, 3, 4, 5].map(() => sampler.observe({ deadline: soon() })),
        { concurrency: 'unbounded' },
      ),
    );

    expect(results).toEqual(Array.from({ length: 5 }, () => ({ _tag: 'Unavailable' })));
    // Two requests filled the slots and the other three shared the third scan.
    expect(await spawnedScans()).toHaveLength(3);
  });

  it('kills the ps of a scan whose last waiter leaves, and starts the queued scan in its slot', async () => {
    const sampler = samplerOf(FAKE_SCAN);

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(sampler.observe({ deadline: soon() }));
        const second = yield* Effect.forkChild(sampler.observe({ deadline: soon() }));
        yield* Effect.sleep(50);
        const queued = yield* Effect.forkChild(sampler.observe({ deadline: soon() }));
        // Both running scans must have logged their pid before one is killed.
        yield* awaitSpawnedScans(2);
        // Interrupting returns only after `leave` killed and reaped the scan's ps.
        yield* Fiber.interrupt(first);
        yield* awaitSpawnedScans(3);
        // Had the abandoned scan kept its slot, the queued one would spawn only after this ended.
        const queuedSpawnedBesideSecond = second.pollUnsafe() === undefined;

        return {
          queuedSpawnedBesideSecond,
          second: yield* Fiber.join(second),
          queued: yield* Fiber.join(queued),
        };
      }),
    );

    const [scanA, scanB, scanC] = await spawnedScans();
    const abandoned = scanOf(results.second) === scanA ? scanB : scanA;

    expect(abandoned).toBeDefined();
    expect(isAlive(abandoned ?? -1)).toBe(false);
    expect(results.queuedSpawnedBesideSecond).toBe(true);
    expect(scanOf(results.queued)).toBe(scanC);
  });

  it('starts an urgent request at once even with both slots busy', async () => {
    const sampler = samplerOf(FAKE_SCAN);

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          Effect.all(
            [sampler.observe({ deadline: soon() }), sampler.observe({ deadline: soon() })],
            { concurrency: 'unbounded' },
          ),
        );

        yield* Effect.sleep(50);
        const queued = yield* Effect.forkChild(sampler.observe({ deadline: soon() }));
        yield* awaitSpawnedScans(2);
        const urgent = yield* Effect.forkChild(sampler.observe({ deadline: soon(), urgent: true }));
        yield* awaitSpawnedScans(3);
        // Had the urgent request queued, its scan would spawn only after a running one ended.
        const urgentSpawnedOverCap = running.pollUnsafe() === undefined;

        return {
          urgentSpawnedOverCap,
          urgent: yield* Fiber.join(urgent),
          queued: yield* Fiber.join(queued),
          running: yield* Fiber.join(running),
        };
      }),
    );

    const urgentScan = scanOf(results.urgent);

    expect(results.urgentSpawnedOverCap).toBe(true);
    expect(urgentScan).toBeDefined();
    expect(results.running.map(scanOf)).not.toContain(urgentScan);
    // The pending scan had not spawned yet, so the urgent request started it for both.
    expect(scanOf(results.queued)).toBe(urgentScan);
    expect(await spawnedScans()).toHaveLength(3);
  });

  it('resolves a queued request as superseded once a termination is requested', async () => {
    const sampler = samplerOf(FAKE_SCAN);
    const terminationRequested = Deferred.makeUnsafe<void>();

    const superseded = await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          Effect.all(
            [sampler.observe({ deadline: soon() }), sampler.observe({ deadline: soon() })],
            { concurrency: 'unbounded' },
          ),
        );

        yield* Effect.sleep(50);

        const queued = yield* Effect.forkChild(
          sampler.observe({ deadline: soon(), supersededBy: terminationRequested }),
        );

        yield* Effect.sleep(20);
        yield* Deferred.succeed(terminationRequested, undefined);
        const result = yield* Fiber.join(queued);
        yield* Fiber.join(running);

        return result;
      }),
    );

    expect(superseded).toEqual({ _tag: 'Superseded' });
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
