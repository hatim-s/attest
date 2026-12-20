import { type ChildProcess, spawn } from 'node:child_process';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';

/** Full-table query without `comm`, which roughly doubles scan time; callers fetch it per descendant. */
const PROCESS_TABLE_COMMAND = ['ps', '-Ao', 'pid=,ppid=,lstart='] as const;

/** Standard wait for a scan's output, measured from the moment its `ps` was spawned. */
const BASE_OBSERVATION_MS = 2000;

/** Longest wait any caller may extend to (the macOS CLI bound from PR #176). */
const EXTENDED_OBSERVATION_MS = 5000;

/**
 * Scans allowed in flight at once. One CLI case asks for a table at launch and again at first
 * output. With a cap of 1 the first-output request queues behind the same case's launch scan, and
 * a fast agent exits before that queued scan starts, so the first-output snapshot is lost and an
 * escaping descendant can go unseen. A cap of 2 lets both of one case's scans start at once, as
 * they did before the sampler, while still bounding `ps` contention under concurrency.
 */
const MAX_RUNNING_SCANS = 2;

/** Time reserved within the extended bound to reap a wedged `ps`. */
const OBSERVER_CLOSE_TIMEOUT_MS = 100;

const PROCESS_TABLE_ROW_PATTERN =
  /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s.*)?$/;

/** One row of the full table. `startedAt` (lstart) is the identity check against pid reuse. */
type ProcessTableRow = { processId: number; parentProcessId: number; startedAt: string };

/** Rows indexed by parent pid, parsed once per scan and walked by each caller from its own roots. */
type ProcessTable = ReadonlyMap<number, readonly ProcessTableRow[]>;

/**
 * Result of one table request. `RootExited` means the root exited before any scan the request
 * may use was spawned. Such a scan could never find a descendant, because the root's children
 * were re-parented when it exited, so callers treat it as an available, empty observation. It is
 * only returned once `ps` has produced a table in this process: on a host without a working
 * `ps`, an empty result must not stand in for the missing tool (docs/specs/agent-contract.md).
 */
type ProcessTableObservation =
  { _tag: 'Observed'; table: ProcessTable } | { _tag: 'Unavailable' } | { _tag: 'RootExited' };

type ProcessTableRequest = {
  /** Done once the root has exited; lets a request that is still queued resolve at once. */
  rootExited?: Deferred.Deferred<void>;
  /** Absolute time after which the request reports `Unavailable`. */
  deadline?: number;
  /**
   * Extends the wait for a slow scan to the extended bound unless this completes first. The same
   * scan keeps running: a replacement query could miss children that already re-parented.
   */
  extendUntil?: Deferred.Deferred<void>;
};

/** One `ps` invocation shared by every request enrolled before it was spawned. */
type Scan = {
  waiters: number;
  child: ChildProcess | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Spawn time in epoch milliseconds. */
  spawned: Deferred.Deferred<number>;
  /** The parsed table, or `undefined` when the scan failed or was abandoned. */
  result: Deferred.Deferred<ProcessTable | undefined>;
  /** Done once the `ps` process has closed or was given up on. */
  finished: Deferred.Deferred<void>;
};

const createScan = (): Scan => ({
  waiters: 0,
  child: undefined,
  timer: undefined,
  spawned: Deferred.makeUnsafe<number>(),
  result: Deferred.makeUnsafe<ProcessTable | undefined>(),
  finished: Deferred.makeUnsafe<void>(),
});

/** Parses `ps -Ao pid=,ppid=,lstart=` output into a ppid index; malformed rows are skipped. */
const parseProcessTable = (text: string): ProcessTable => {
  const table = new Map<number, ProcessTableRow[]>();

  for (const line of text.split('\n')) {
    const match = PROCESS_TABLE_ROW_PATTERN.exec(line);
    const processId = Number(match?.[1]);
    const parentProcessId = Number(match?.[2]);
    const startedAt = match?.[3];

    if (!Number.isSafeInteger(processId) || !Number.isSafeInteger(parentProcessId)) continue;

    if (startedAt === undefined) continue;
    const siblings = table.get(parentProcessId) ?? [];
    siblings.push({ processId, parentProcessId, startedAt });
    table.set(parentProcessId, siblings);
  }

  return table;
};

/**
 * Returns every row reachable from `rootProcessIds` through the ppid chain, excluding the roots.
 * The visited set stops self-parent rows and loops.
 */
const findDescendantRows = (
  table: ProcessTable,
  rootProcessIds: readonly number[],
): ProcessTableRow[] => {
  const descendants: ProcessTableRow[] = [];
  const visited = new Set(rootProcessIds);
  const pending = [...rootProcessIds];

  for (let index = 0; index < pending.length; index += 1) {
    for (const row of table.get(pending[index] ?? -1) ?? []) {
      if (visited.has(row.processId)) continue;
      visited.add(row.processId);
      descendants.push(row);
      pending.push(row.processId);
    }
  }

  return descendants;
};

/** Resolves a scan's result immediately when it is already known, otherwise waits up to `ms`. */
const awaitResult = (
  scan: Scan,
  ms: number,
): Effect.Effect<Option.Option<ProcessTable | undefined>> =>
  Deferred.isDoneUnsafe(scan.result) || ms > 0
    ? Effect.timeoutOption(Effect.interruptible(Deferred.await(scan.result)), Math.max(0, ms))
    : Effect.succeed(Option.none());

const toObservation = (
  result: Option.Option<ProcessTable | undefined>,
): ProcessTableObservation => {
  const table = Option.getOrUndefined(result);

  return table === undefined ? { _tag: 'Unavailable' } : { _tag: 'Observed', table };
};

/**
 * Shares full process-table scans between concurrent callers. At most `MAX_RUNNING_SCANS` `ps`
 * processes run at a time. A request joins the pending scan (queued, not yet spawned) if there is
 * one; otherwise it starts a scan at once when a slot is free, or becomes the pending scan that
 * later requests share until a slot frees. A request never joins a scan spawned before it asked,
 * so a table always reflects the system at or after the request time. When every waiter of a
 * running scan has left, the scan is killed so an abandoned `ps` never holds a slot.
 */
class ProcessTableSampler {
  private readonly running = new Set<Scan>();
  private queued: Scan | undefined;
  /** Set once any scan produced a table; gates the `RootExited` shortcut. */
  private tableObserved = false;
  private readonly command: readonly string[];

  constructor(command: readonly string[] = PROCESS_TABLE_COMMAND) {
    this.command = command;
  }

  /** Requests a table observed at or after this call. */
  observe = Effect.fn('process.observeTable')(function* (
    this: ProcessTableSampler,
    request: ProcessTableRequest = {},
  ): Effect.fn.Return<ProcessTableObservation> {
    // Any scan from now on starts after the root exited, so it could not find a descendant.
    if (this.rootExitedFirst(request)) {
      return { _tag: 'RootExited' } as const;
    }

    const scan = this.enroll();

    return yield* this.awaitScan(scan, request).pipe(Effect.ensuring(this.leave(scan)));
  });

  /** Adds one waiter to the pending scan, a newly started scan, or a new pending scan. */
  private enroll(): Scan {
    const scan = this.queued ?? createScan();
    scan.waiters += 1;

    if (scan === this.queued) return scan;

    if (this.running.size < MAX_RUNNING_SCANS) {
      this.running.add(scan);
      this.launch(scan);
    } else {
      this.queued = scan;
    }

    return scan;
  }

  /** Whether the root has exited and `ps` has already proved it works on this host. */
  private rootExitedFirst(request: ProcessTableRequest): boolean {
    return (
      this.tableObserved &&
      request.rootExited !== undefined &&
      Deferred.isDoneUnsafe(request.rootExited)
    );
  }

  /** Waits for the scan to spawn (or the root to exit), then for its output within the budget. */
  private readonly awaitScan = Effect.fn('process.awaitTableScan')(function* (
    this: ProcessTableSampler,
    scan: Scan,
    request: ProcessTableRequest,
  ): Effect.fn.Return<ProcessTableObservation> {
    const limit = request.deadline ?? Number.POSITIVE_INFINITY;

    // Waits until the scan spawns, the deadline passes, or (when watched) the root exits.
    // raceFirst, not raceAll: raceAll re-raises an interrupt the caller already handled, which
    // would abort a masked cleanup sweep that observes after its fiber was interrupted.
    const awaitSpawn = (watchRoot: boolean): Effect.Effect<unknown> => {
      const waits: Effect.Effect<unknown>[] = [Deferred.await(scan.spawned)];

      if (watchRoot && request.rootExited) waits.push(Deferred.await(request.rootExited));

      if (request.deadline !== undefined) waits.push(Effect.sleep(Math.max(0, limit - Date.now())));

      return waits
        .map((wait) => Effect.interruptible(wait))
        .reduce((left, right) => Effect.raceFirst(left, right));
    };

    if (!Deferred.isDoneUnsafe(scan.spawned)) {
      yield* awaitSpawn(true);

      // A scan spawned while the root was alive is still awaited, even if the root exited since.
      if (!Deferred.isDoneUnsafe(scan.spawned) && this.rootExitedFirst(request)) {
        return { _tag: 'RootExited' };
      }

      // The root exited before `ps` proved it works here, so wait for the real scan instead.
      if (!Deferred.isDoneUnsafe(scan.spawned)) yield* awaitSpawn(false);

      if (!Deferred.isDoneUnsafe(scan.spawned)) return { _tag: 'Unavailable' };
    }

    const spawnedAt = yield* Deferred.await(scan.spawned);
    const baseDeadline = Math.min(spawnedAt + BASE_OBSERVATION_MS, limit);
    const first = yield* awaitResult(scan, baseDeadline - Date.now());

    if (Option.isSome(first) || request.extendUntil === undefined) return toObservation(first);

    const extendedDeadline = Math.min(
      spawnedAt + EXTENDED_OBSERVATION_MS - OBSERVER_CLOSE_TIMEOUT_MS,
      limit,
    );

    if (extendedDeadline <= Date.now()) return toObservation(first);

    // Extra observation time must never delay a requested termination.
    const extended = yield* Effect.raceFirst(
      awaitResult(scan, extendedDeadline - Date.now()),
      Effect.interruptible(Deferred.await(request.extendUntil)).pipe(Effect.as(first)),
    );

    return toObservation(extended);
  });

  /**
   * Removes one waiter. The last waiter of a running, unfinished scan kills its `ps` and waits a
   * bounded time for the close, so a stalled `ps` is reaped before the request returns.
   */
  private leave(scan: Scan): Effect.Effect<void> {
    return Effect.suspend(() => {
      scan.waiters -= 1;

      if (scan.waiters > 0 || !this.running.has(scan) || Deferred.isDoneUnsafe(scan.result)) {
        return Effect.void;
      }

      this.abandon(scan);

      return Effect.timeoutOption(Deferred.await(scan.finished), OBSERVER_CLOSE_TIMEOUT_MS).pipe(
        Effect.asVoid,
      );
    });
  }

  /** Spawns one `ps` and settles the scan from its callbacks, without running any Effect. */
  private launch(scan: Scan): void {
    const [executable, ...argumentsList] = this.command;
    Deferred.doneUnsafe(scan.spawned, Effect.succeed(Date.now()));

    let child: ChildProcess;

    try {
      if (executable === undefined) throw new TypeError('Process table command is empty');
      child = spawn(executable, argumentsList, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      this.settle(scan, undefined);
      this.finish(scan);

      return;
    }

    scan.child = child;
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));

    child.once('error', () => {
      this.settle(scan, undefined);
      this.finish(scan);
    });

    child.once('close', (code: number | null) => {
      const output = Buffer.concat(chunks).toString('utf8');
      this.settle(scan, code === 0 ? parseProcessTable(output) : undefined);
      this.finish(scan);
    });

    // Every waiter bounds its own wait and leaves; this guard only stops a leaked `ps`.
    scan.timer = setTimeout(() => this.abandon(scan), EXTENDED_OBSERVATION_MS);
  }

  /** Kills a scan that nobody can use any more and finishes it if no close arrives in time. */
  private abandon(scan: Scan): void {
    const child = scan.child;
    this.settle(scan, undefined);

    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }

    setTimeout(() => this.finish(scan), OBSERVER_CLOSE_TIMEOUT_MS).unref();
  }

  private settle(scan: Scan, table: ProcessTable | undefined): void {
    if (table !== undefined) this.tableObserved = true;
    Deferred.doneUnsafe(scan.result, Effect.succeed(table));
  }

  /** Releases the scan's slot and starts the pending scan if anyone still waits for it. */
  private finish(scan: Scan): void {
    if (Deferred.isDoneUnsafe(scan.finished)) return;
    Deferred.doneUnsafe(scan.finished, Effect.void);
    clearTimeout(scan.timer);
    scan.child?.stdout?.destroy();

    if (!this.running.delete(scan)) return;
    const next = this.queued;
    this.queued = undefined;

    // A pending scan whose waiters all left (their roots exited) is dropped without spawning.
    if (next !== undefined && next.waiters > 0) {
      this.running.add(next);
      this.launch(next);
    }
  }
}

/** The process-wide sampler every descendant observation goes through. */
const processTableSampler = new ProcessTableSampler();

export {
  findDescendantRows,
  parseProcessTable,
  ProcessTableSampler,
  processTableSampler,
  type ProcessTable,
  type ProcessTableObservation,
  type ProcessTableRequest,
  type ProcessTableRow,
};
