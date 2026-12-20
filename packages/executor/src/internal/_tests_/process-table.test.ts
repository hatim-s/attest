import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
 * Fake `ps`: logs its pid to `$1`, blocks until the release file `$2` exists, then prints one
 * child of FAKE_ROOT whose pid is its own, so every observation names the scan it came from.
 * Scans end only when a test releases them, so no assertion races the clock. The loop also stops
 * once the test directory is gone, so a scan left behind by a failed test cannot run forever.
 */
const FAKE_SCAN = `echo $$ >> "$1"; while [ -d "\${2%/*}" ] && [ ! -e "$2" ]; do /bin/sleep 0.01; done; echo "$$ ${String(FAKE_ROOT)} Thu Aug  6 19:00:00 2026"`;

/** FAKE_SCAN that fails once released. */
const FAILING_SCAN = `echo $$ >> "$1"; while [ -d "\${2%/*}" ] && [ ! -e "$2" ]; do /bin/sleep 0.01; done; exit 2`;

/** Bounds far beyond any test, so only the release file decides when a scan ends. */
const TEST_BOUNDS = { snapshotMs: 60_000, sweepMs: 120_000 };

/** Returns the pid of the scan an observation came from, or undefined when it has no table. */
const scanOf = (observation: ProcessTableObservation): number | undefined =>
  observation._tag === 'Observed'
    ? findDescendantRows(observation.table, [FAKE_ROOT])[0]?.processId
    : undefined;

/** A deadline beyond any test. */
const later = (): number => Date.now() + 60_000;

/** Lets forked fibers run far enough to enroll; no process is involved. */
const settleFibers = Effect.sleep(20);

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
  let releaseFile = '';

  /** A sampler that runs `script` as its `ps`, with bounds no test reaches. */
  const samplerOf = (script: string): ProcessTableSampler =>
    new ProcessTableSampler(['/bin/sh', '-c', script, 'fake-ps', log, releaseFile], TEST_BOUNDS);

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

  /** Lets every running and future fake scan finish. */
  const release = Effect.promise(() => writeFile(releaseFile, ''));

  /** Makes later fake scans block again. */
  const hold = Effect.promise(() => rm(releaseFile, { force: true }));

  /** Two requests that take both slots. */
  const fillSlots = (sampler: ProcessTableSampler) =>
    Effect.all([sampler.observe({ deadline: later() }), sampler.observe({ deadline: later() })], {
      concurrency: 'unbounded',
    });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'attest-sampler-'));
    log = join(directory, 'scans');
    releaseFile = join(directory, 'release');
  });

  afterEach(async () => {
    // Release any scan still blocked, so a failed or timed-out test leaves no looping shell.
    await writeFile(releaseFile, '').catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  });

  it('starts two scans at once, then shares one pending scan among later requests', async () => {
    const sampler = samplerOf(FAKE_SCAN);

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(fillSlots(sampler));
        yield* awaitSpawnedScans(2);

        const pending = yield* Effect.forkChild(
          Effect.all(
            [1, 2, 3].map(() => sampler.observe({ deadline: later() })),
            { concurrency: 'unbounded' },
          ),
        );

        yield* settleFibers;
        yield* release;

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
        yield* release;
        yield* sampler.observe({ deadline: later() });
        yield* hold;

        const running = yield* Effect.forkChild(fillSlots(sampler));
        yield* awaitSpawnedScans(3);
        const queued = yield* Effect.forkChild(sampler.observe({ deadline: later(), rootExited }));
        yield* settleFibers;
        yield* Deferred.succeed(rootExited, undefined);
        const queuedResult = yield* Fiber.join(queued);
        // The running scans are held, so the queued request resolved without waiting for them.
        const stillRunning = running.pollUnsafe() === undefined;
        yield* release;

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

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(fillSlots(sampler));
        yield* awaitSpawnedScans(2);
        // The root has exited, but no scan has proved ps works, so this must not resolve empty.
        const exited = yield* Effect.forkChild(sampler.observe({ deadline: later(), rootExited }));
        yield* settleFibers;
        const waitedForScan = exited.pollUnsafe() === undefined;
        yield* release;
        const result = yield* Fiber.join(exited);
        yield* Fiber.join(running);

        return { result, waitedForScan };
      }),
    );

    expect(results.waitedForScan).toBe(true);
    expect(results.result).toEqual({ _tag: 'Unavailable' });
    // The exited-root request ran the queued scan instead of skipping it.
    expect(await spawnedScans()).toHaveLength(3);
  });

  it('gives every waiter of a failed scan an unavailable observation', async () => {
    const sampler = samplerOf(FAILING_SCAN);

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const all = yield* Effect.forkChild(
          Effect.all(
            [1, 2, 3, 4, 5].map(() => sampler.observe({ deadline: later() })),
            { concurrency: 'unbounded' },
          ),
        );

        yield* awaitSpawnedScans(2);
        yield* release;

        return yield* Fiber.join(all);
      }),
    );

    expect(results).toEqual(Array.from({ length: 5 }, () => ({ _tag: 'Unavailable' })));
    // Two requests filled the slots and the other three shared the third scan.
    expect(await spawnedScans()).toHaveLength(3);
  });

  it('kills the ps of a scan whose last waiter leaves, and starts the queued scan in its slot', async () => {
    const sampler = samplerOf(FAKE_SCAN);

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(sampler.observe({ deadline: later() }));
        const second = yield* Effect.forkChild(sampler.observe({ deadline: later() }));
        // Both running scans must have logged their pid before one is killed.
        yield* awaitSpawnedScans(2);
        const queued = yield* Effect.forkChild(sampler.observe({ deadline: later() }));
        yield* settleFibers;
        // Interrupting returns only after `leave` killed and reaped the scan's ps.
        yield* Fiber.interrupt(first);
        // The surviving scan is held, so only a freed slot lets the queued scan spawn now.
        yield* awaitSpawnedScans(3);
        const queuedSpawnedBesideSecond = second.pollUnsafe() === undefined;
        yield* release;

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
        const running = yield* Effect.forkChild(fillSlots(sampler));
        yield* awaitSpawnedScans(2);
        const queued = yield* Effect.forkChild(sampler.observe({ deadline: later() }));
        yield* settleFibers;

        const urgent = yield* Effect.forkChild(
          sampler.observe({ deadline: later(), urgent: true }),
        );

        // Both slots are held, so only an urgent scan over the cap can spawn now.
        yield* awaitSpawnedScans(3);
        const urgentSpawnedOverCap = running.pollUnsafe() === undefined;
        yield* release;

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
        const running = yield* Effect.forkChild(fillSlots(sampler));
        yield* awaitSpawnedScans(2);

        const queued = yield* Effect.forkChild(
          sampler.observe({ deadline: later(), supersededBy: terminationRequested }),
        );

        yield* settleFibers;
        yield* Deferred.succeed(terminationRequested, undefined);
        const result = yield* Fiber.join(queued);
        yield* release;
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
