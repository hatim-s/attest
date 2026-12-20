import { type ChildProcess, spawn } from 'node:child_process';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Exit from 'effect/Exit';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';

import { errnoCode } from './errno-code.js';
import {
  findDescendantRows,
  OBSERVER_CLOSE_TIMEOUT_MS,
  PROCESS_SNAPSHOT_TIMEOUT_MS,
  processTableSampler,
  SWEEP_DEADLINE_MS,
  type ProcessTableRequest,
  type ProcessTableRow,
} from './process-table.js';

/** Retains a failed ps release without replacing the observation's primary Cause. */
class ProcessObservationCleanup extends Context.Service<
  ProcessObservationCleanup,
  Cause.Cause<never>
>()('attest/executor/ProcessObservationCleanup') {}

const PROCESS_EXIT_POLL_INTERVAL_MS = 25;

/**
 * How long the sweep waits for the direct child to be reaped after the group SIGKILL. It is its
 * own allowance rather than a share of the sweep deadline, because a grace as long as the sweep
 * sends SIGKILL at that deadline and would leave no time at all. It matches the callers' 1 s waits
 * for the child's close.
 */
const ROOT_REAP_ALLOWANCE_MS = 1000;

const IDENTITY_QUERY_FIELDS = 'pid=,lstart=,comm=';

type ProcessIdentity = {
  processId: number;
  startedAt: string;
  command: string;
};

/** Separates an unavailable observation from an observed empty descendant set. */
type ProcessSnapshot = { identities: ProcessIdentity[]; available: boolean };

/** Cleanup is confirmed only when observation succeeded and no known descendant survives. */
type ProcessCleanup = { unreapedProcessIds: number[]; cleanupConfirmed: boolean };

const PROCESS_IDENTITY_PATTERN =
  /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+?)\s*$/;

const isMissingProcess = (cause: unknown): boolean => errnoCode(cause) === 'ESRCH';

const isPermissionDenied = (cause: unknown): boolean => errnoCode(cause) === 'EPERM';

/** Sends a signal to a pid, or to its whole group when negated; gone or foreign targets are skipped. */
const sendSignal = (target: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(target, signal);
  } catch (error) {
    if (isMissingProcess(error) || isPermissionDenied(error)) return;
    throw error;
  }
};

const processIds = (identities: readonly ProcessIdentity[]): number[] =>
  identities.map(({ processId }) => processId);

/** Waits until the poll interval, the grace deadline, or the sweep deadline, whichever is first. */
const waitForNextPoll = (graceDeadline: number, sweepDeadline: number): Effect.Effect<void> =>
  Effect.sleep(
    Math.min(
      PROCESS_EXIT_POLL_INTERVAL_MS,
      Math.max(0, graceDeadline - Date.now()),
      Math.max(0, sweepDeadline - Date.now()),
    ),
  );

const isProcessGroupAlive = (processId: number): boolean => {
  try {
    process.kill(-processId, 0);

    return true;
  } catch (error) {
    if (isMissingProcess(error)) {
      return false;
    }

    if (isPermissionDenied(error)) {
      return true;
    }

    throw error;
  }
};

/**
 * Runs one bounded ps query. A wedged ps must never stall agent termination, so expiry kills the
 * snapshot child and deliberately degrades cleanup to process-group-only best effort.
 */
const readProcessListing = Effect.fn('process.readListing')(function* (
  argumentsList: readonly string[],
  deadline = Date.now() + PROCESS_SNAPSHOT_TIMEOUT_MS,
  options: { emptyWhenNoMatch?: boolean; terminationRequested?: Deferred.Deferred<void> } = {},
): Effect.fn.Return<string | undefined> {
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const timeoutMs = Math.min(PROCESS_SNAPSHOT_TIMEOUT_MS, deadline - Date.now());

      if (timeoutMs <= 0) return undefined;

      const spawned = yield* Effect.try({
        try: () => spawn('ps', [...argumentsList], { stdio: ['ignore', 'pipe', 'ignore'] }),
        catch: () => undefined,
      }).pipe(Effect.result);

      if (spawned._tag === 'Failure') return undefined;
      const snapshot = spawned.success;
      const chunks: Buffer[] = [];
      const completion = Deferred.makeUnsafe<string | undefined>();
      const closed = Deferred.makeUnsafe<void>();

      const data = (chunk: Buffer): void => {
        chunks.push(chunk);
      };

      const error = (): void => {
        Deferred.doneUnsafe(completion, Effect.succeed(undefined));
      };

      const close = (code: number | null): void => {
        const output = Buffer.concat(chunks).toString('utf8');
        const noMatch = options.emptyWhenNoMatch === true && code === 1 && output.trim() === '';
        Deferred.doneUnsafe(completion, Effect.succeed(code === 0 || noMatch ? output : undefined));
        Deferred.doneUnsafe(closed, Effect.void);
      };

      snapshot.stdout?.on('data', data);
      snapshot.once('error', error);
      snapshot.once('close', close);

      // A busy Mac can take more than two seconds to deliver the process table. Keep
      // the same query because a replacement could miss children that already reparented.
      const observe = Effect.gen(function* () {
        const listing = Effect.interruptible(Deferred.await(completion));
        const first = yield* Effect.timeoutOption(listing, timeoutMs);

        if (Option.isSome(first) || !options.terminationRequested) return first;

        // Reserve time to reap a wedged observer within the same deadline.
        const remaining = deadline - Date.now() - OBSERVER_CLOSE_TIMEOUT_MS;

        if (remaining <= 0) return first;

        // Extra observation time must never delay a requested termination.
        return yield* Effect.raceFirst(
          Effect.timeoutOption(listing, remaining).pipe(Effect.interruptible),
          Deferred.await(options.terminationRequested).pipe(Effect.as(first), Effect.interruptible),
        );
      });

      const primary = yield* Effect.exit(restore(observe));

      const cleanup = yield* Effect.exit(
        Effect.gen(function* () {
          if (snapshot.exitCode === null && snapshot.signalCode === null) snapshot.kill('SIGKILL');

          // Joining is bounded by the sweep's remaining budget. Missing close means unavailable evidence.
          const joined = yield* Effect.timeoutOption(
            Effect.interruptible(Deferred.await(closed)),
            Math.max(0, Math.min(OBSERVER_CLOSE_TIMEOUT_MS, deadline - Date.now())),
          );

          snapshot.stdout?.off('data', data);
          snapshot.stdout?.destroy();

          return Option.isSome(joined);
        }),
      );

      if (Exit.isFailure(primary)) {
        if (Exit.isFailure(cleanup)) {
          return yield* Effect.failCause(
            Cause.annotate(primary.cause, Context.make(ProcessObservationCleanup, cleanup.cause)),
          );
        }

        return yield* Effect.failCause(primary.cause);
      }

      if (Exit.isFailure(cleanup) || !cleanup.value) return undefined;

      return Option.getOrUndefined(primary.value);
    }),
  );
});

/** Parses the output of one batched identity query. */
const parseIdentitySnapshot = (snapshotText: string): ProcessIdentity[] => {
  return snapshotText.split('\n').flatMap((line) => {
    const match = PROCESS_IDENTITY_PATTERN.exec(line);
    const processId = Number(match?.[1]);
    const startedAt = match?.[2];
    const command = match?.[3];

    return Number.isSafeInteger(processId) && startedAt !== undefined && command !== undefined
      ? [{ processId, startedAt, command }]
      : [];
  });
};

/** Keys a process by pid, start time, and command so a reused pid never matches an old identity. */
const identityKey = (identity: ProcessIdentity): string => {
  return `${String(identity.processId)}\u0000${identity.startedAt}\u0000${identity.command}`;
};

const mergeIdentities = (
  identitiesByKey: Map<string, ProcessIdentity>,
  identities: readonly ProcessIdentity[],
): void => {
  for (const identity of identities) {
    identitiesByKey.set(identityKey(identity), identity);
  }
};

/**
 * Reads pid, start time and command for the given pids in one targeted query, keyed by pid. A pid
 * that no longer exists is absent from the map; `undefined` means the query was unavailable.
 */
const readCurrentIdentities = Effect.fn('process.readCurrentIdentities')(function* (
  queriedProcessIds: readonly number[],
  deadline: number,
  terminationRequested?: Deferred.Deferred<void>,
): Effect.fn.Return<Map<number, ProcessIdentity> | undefined> {
  const snapshotText = yield* readProcessListing(
    ['-o', IDENTITY_QUERY_FIELDS, '-p', [...new Set(queriedProcessIds)].join(',')],
    deadline,
    terminationRequested === undefined
      ? { emptyWhenNoMatch: true }
      : { emptyWhenNoMatch: true, terminationRequested },
  );

  if (snapshotText === undefined) return undefined;

  return new Map(
    parseIdentitySnapshot(snapshotText).map((identity) => [identity.processId, identity]),
  );
});

/** Keeps the identities whose pid still has the same start time and command. */
const keepUnchangedIdentities = (
  identities: readonly ProcessIdentity[],
  currentByProcessId: ReadonlyMap<number, ProcessIdentity>,
): ProcessIdentity[] =>
  identities.filter((identity) => {
    const current = currentByProcessId.get(identity.processId);

    return current?.startedAt === identity.startedAt && current.command === identity.command;
  });

/**
 * Turns table rows into identities, taking each command from the targeted query. A row whose pid
 * is gone or now has another start time has exited or was reused, and is dropped.
 */
const describeRows = (
  rows: readonly ProcessTableRow[],
  currentByProcessId: ReadonlyMap<number, ProcessIdentity>,
): ProcessIdentity[] =>
  rows.flatMap((row) => {
    const current = currentByProcessId.get(row.processId);

    return current?.startedAt === row.startedAt ? [current] : [];
  });

/** Revalidates pid, start time and command before any descendant signal. */
const readMatchingIdentities = Effect.fn('process.readMatchingIdentities')(function* (
  identities: readonly ProcessIdentity[],
  deadline: number,
): Effect.fn.Return<ProcessIdentity[] | undefined> {
  if (identities.length === 0) {
    return [];
  }

  const currentByProcessId = yield* readCurrentIdentities(processIds(identities), deadline);

  return currentByProcessId === undefined
    ? undefined
    : keepUnchangedIdentities(identities, currentByProcessId);
});

/**
 * Adds the command to descendant rows found in the full table. The full table omits `comm` to
 * halve scan time, so this targeted query runs only when descendants were found.
 */
const describeDescendantRows = Effect.fn('process.describeDescendantRows')(function* (
  rows: readonly ProcessTableRow[],
  deadline: number,
  terminationRequested?: Deferred.Deferred<void>,
): Effect.fn.Return<ProcessIdentity[] | undefined> {
  if (rows.length === 0) return [];

  const currentByProcessId = yield* readCurrentIdentities(
    rows.map((row) => row.processId),
    deadline,
    terminationRequested,
  );

  return currentByProcessId === undefined ? undefined : describeRows(rows, currentByProcessId);
});

/** Identities a sweep may signal, and the subset that came from newly discovered table rows. */
type SignalTargets = { matches: ProcessIdentity[]; described: ProcessIdentity[] };

/**
 * Revalidates tracked identities and describes newly discovered rows with one targeted query, so
 * the sweep runs as many `ps` processes as when the full table carried `comm`. `matches` holds
 * every identity still safe to signal; `undefined` means the query was unavailable.
 */
const readSignalTargets = Effect.fn('process.readSignalTargets')(function* (
  identities: readonly ProcessIdentity[],
  rows: readonly ProcessTableRow[],
  deadline: number,
): Effect.fn.Return<SignalTargets | undefined> {
  if (identities.length === 0 && rows.length === 0) return { matches: [], described: [] };

  const currentByProcessId = yield* readCurrentIdentities(
    [...processIds(identities), ...rows.map((row) => row.processId)],
    deadline,
  );

  if (currentByProcessId === undefined) return undefined;
  const described = describeRows(rows, currentByProcessId);
  const matchesByKey = new Map<string, ProcessIdentity>();
  mergeIdentities(matchesByKey, keepUnchangedIdentities(identities, currentByProcessId));
  mergeIdentities(matchesByKey, described);

  return { matches: [...matchesByKey.values()], described };
});

/** Inputs that let a shared descendant observation finish early, jump the queue or wait longer. */
type SnapshotOptions = {
  /** Done once the root has exited; a request still queued then resolves as available and empty. */
  rootExited?: Deferred.Deferred<void>;
  /**
   * CLI termination request. It extends the macOS wait for a slow scan, and resolves a request
   * still queued as available and empty, because the cleanup sweep's own discovery follows.
   */
  terminationRequested?: Deferred.Deferred<void>;
  /** Teardown snapshots start their own scan instead of waiting for a free slot. */
  urgent?: boolean;
};

/**
 * Observes the root's descendants through the shared process-table sampler without interpreting
 * an unavailable listing as an empty tree. One deadline, fixed here, covers the queue wait, the
 * table scan and the targeted `comm` query: 2 s, or on macOS for a CLI caller that passes
 * `terminationRequested`, the 5 s bound from PR #176.
 */
const observeProcessSnapshot = Effect.fn('process.listDescendantProcesses')(function* (
  rootProcessId: number,
  options: SnapshotOptions = {},
): Effect.fn.Return<ProcessSnapshot> {
  const extendUntil = process.platform === 'darwin' ? options.terminationRequested : undefined;

  const deadline =
    Date.now() + (extendUntil === undefined ? PROCESS_SNAPSHOT_TIMEOUT_MS : SWEEP_DEADLINE_MS);

  const request: ProcessTableRequest = { deadline };

  if (options.rootExited !== undefined) request.rootExited = options.rootExited;

  if (extendUntil !== undefined) request.extendUntil = extendUntil;

  if (options.terminationRequested !== undefined) {
    request.supersededBy = options.terminationRequested;
  }

  if (options.urgent === true) request.urgent = true;
  const observation = yield* processTableSampler.observe(request);

  if (observation._tag === 'Unavailable') return { identities: [], available: false };

  // RootExited: no later scan could find a descendant. Superseded: the sweep's discovery follows.
  if (observation._tag !== 'Observed') return { identities: [], available: true };

  const identities = yield* describeDescendantRows(
    findDescendantRows(observation.table, [rootProcessId]),
    deadline,
    extendUntil,
  );

  return identities === undefined
    ? { identities: [], available: false }
    : { identities, available: true };
});

/** Non-CLI callers keep the standard observation bound. */
const listDescendantProcesses = (
  rootProcessId: number,
  options: Pick<SnapshotOptions, 'rootExited' | 'urgent'> = {},
) => observeProcessSnapshot(rootProcessId, options);

/** Returns a Deferred that completes once `child` has exited, at once if it already has. */
const observeProcessExit = (child: ChildProcess): Deferred.Deferred<void> => {
  const exited = Deferred.makeUnsafe<void>();

  if (child.exitCode !== null || child.signalCode !== null) {
    Deferred.doneUnsafe(exited, Effect.void);
  } else {
    child.once('exit', () => Deferred.doneUnsafe(exited, Effect.void));
  }

  return exited;
};

/**
 * Finds table rows for descendants of the owned root and every previously tracked child. The rows
 * carry no command: callers describe them with the revalidation query that follows, so a kill
 * path can signal the group first. Discovery runs on the kill path, so it never queues behind
 * other callers: its scan starts at once, as on main. `undefined` means the table was unavailable.
 */
const discoverDescendantRows = Effect.fn('process.discoverDescendantRows')(function* (
  rootProcessId: number,
  knownIdentities: readonly ProcessIdentity[],
  deadline: number,
): Effect.fn.Return<ProcessTableRow[] | undefined> {
  // No rootExited here: tracked children can outlive the root and keep descendants of their own.
  const observation = yield* processTableSampler.observe({ deadline, urgent: true });

  return observation._tag === 'Observed'
    ? findDescendantRows(observation.table, [rootProcessId, ...processIds(knownIdentities)])
    : undefined;
});

/** Observes new descendants during grace and signals only revalidated identities. */
const waitThroughTerminationGrace = Effect.fn('process.waitThroughTerminationGrace')(function* (
  rootProcessId: number,
  identitiesByKey: Map<string, ProcessIdentity>,
  graceDeadline: number,
  sweepDeadline: number,
): Effect.fn.Return<boolean> {
  while (Date.now() < graceDeadline && Date.now() < sweepDeadline) {
    const identities = [...identitiesByKey.values()];
    const rows = yield* discoverDescendantRows(rootProcessId, identities, sweepDeadline);

    if (rows === undefined) {
      return false;
    }

    const targets = yield* readSignalTargets(identities, rows, sweepDeadline);

    if (targets === undefined) {
      return false;
    }

    const newIdentities = targets.described.filter(
      (identity) => !identitiesByKey.has(identityKey(identity)),
    );

    mergeIdentities(identitiesByKey, newIdentities);
    const survivors = targets.matches;
    const newIdentityKeys = new Set(newIdentities.map(identityKey));

    for (const identity of survivors) {
      if (newIdentityKeys.has(identityKey(identity))) {
        sendSignal(identity.processId, 'SIGTERM');
      }
    }

    if (!isProcessGroupAlive(rootProcessId) && survivors.length === 0) {
      return true;
    }

    yield* waitForNextPoll(graceDeadline, sweepDeadline);
  }

  return true;
});

/**
 * Re-reads identities until none survive or `pollDeadline` passes. `complete` is false when ps
 * became unavailable mid-poll; `survivors` then holds the last identities known to be alive.
 */
const pollSurvivors = Effect.fn('process.pollSurvivors')(function* (
  identities: readonly ProcessIdentity[],
  pollDeadline: number,
  sweepDeadline: number,
): Effect.fn.Return<{ survivors: ProcessIdentity[]; complete: boolean }> {
  const initial = yield* readMatchingIdentities(identities, sweepDeadline);

  if (initial === undefined) return { survivors: [...identities], complete: false };
  let survivors: ProcessIdentity[] = initial;

  while (survivors.length > 0 && Date.now() < pollDeadline) {
    yield* waitForNextPoll(pollDeadline, sweepDeadline);

    const next: ProcessIdentity[] | undefined = yield* readMatchingIdentities(
      survivors,
      sweepDeadline,
    );

    if (next === undefined) return { survivors, complete: false };
    survivors = next;
  }

  return { survivors, complete: true };
});

const isDirectChildAlive = (child: ChildProcess): boolean => {
  return child.exitCode === null && child.signalCode === null;
};

/**
 * Sends the group SIGKILL while the direct child is live, then waits up to
 * `ROOT_REAP_ALLOWANCE_MS` for Node to reap the child. The sweep may run no `ps` after this point,
 * so without the wait it could return, and report cleanup confirmed, while the killed child is
 * still alive. Returns at once when the child is already reaped.
 */
const killGroupAndAwaitChild = Effect.fn('process.killGroupAndAwaitChild')(function* (
  child: ChildProcess,
  rootProcessId: number,
): Effect.fn.Return<void> {
  if (!isDirectChildAlive(child)) return;
  sendSignal(-rootProcessId, 'SIGKILL');
  const reapDeadline = Date.now() + ROOT_REAP_ALLOWANCE_MS;

  // `exitCode` and `signalCode` change only when the event loop handles the exit, so sleep
  // between checks instead of spinning.
  while (isDirectChildAlive(child) && Date.now() < reapDeadline) {
    yield* Effect.sleep(
      Math.min(PROCESS_EXIT_POLL_INTERVAL_MS, Math.max(0, reapDeadline - Date.now())),
    );
  }

  // The loop resumes from a timer callback, and Node runs timers before it handles child exits
  // in the same turn. One `setImmediate` turn lets an exit that landed at the deadline be seen
  // before the caller reads the child.
  if (isDirectChildAlive(child)) {
    yield* Effect.callback<void>((resume) => {
      setImmediate(() => resume(Effect.void));
    });
  }
});

const signalIdentities = (identities: readonly ProcessIdentity[], signal: NodeJS.Signals): void => {
  for (const identity of identities) sendSignal(identity.processId, signal);
};

/** Starts a CLI agent in its own process group for best-effort macOS/Linux tree containment. */
const spawnInProcessGroup = (
  command: readonly string[],
  options: { cwd: string; env: Record<string, string> },
): ChildProcess => {
  const [executable, ...argumentsList] = command;

  if (executable === undefined) {
    throw new TypeError('CLI agent command must contain an executable');
  }

  return spawn(executable, argumentsList, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
};

/**
 * Performs the hardened best-effort cleanup sweep required by docs/specs/agent-contract.md on every
 * terminal path. Batched identity checks are best-effort detection that reduces PID-reuse risk;
 * same-second same-command reuse and check-to-kill races remain possible. Verified survivors and
 * candidates left when the five-second sweep deadline expires are returned for diagnostics.
 */
const killProcessTree = Effect.fn('process.killProcessTree')(function* (
  child: ChildProcess,
  options: {
    graceMs: number;
    initialDescendants?: readonly ProcessIdentity[];
    /** A failed earlier snapshot cannot be repaired after descendants may have reparented. */
    initialObservationAvailable?: boolean;
    /** Whether the direct child is still owned and live, allowing process-group signalling. */
    signalProcessGroup: boolean;
  },
): Effect.fn.Return<ProcessCleanup> {
  const rootProcessId = child.pid;

  if (rootProcessId === undefined) {
    return { unreapedProcessIds: [], cleanupConfirmed: true };
  }

  const result = (
    identities: readonly ProcessIdentity[],
    available = true,
    undescribedRows: readonly ProcessTableRow[] = [],
  ): ProcessCleanup => {
    // A group-signalled child still alive here outlived the group SIGKILL and the reap allowance.
    const survivingRoot =
      options.signalProcessGroup && isDirectChildAlive(child) ? [rootProcessId] : [];

    const unreapedProcessIds = [
      ...new Set([
        ...survivingRoot,
        ...processIds(identities),
        ...undescribedRows.map((row) => row.processId),
      ]),
    ];

    return {
      unreapedProcessIds,
      cleanupConfirmed:
        available &&
        options.initialObservationAvailable !== false &&
        unreapedProcessIds.length === 0,
    };
  };

  const sweepDeadline = Date.now() + SWEEP_DEADLINE_MS;
  const graceDeadline = Math.min(sweepDeadline, Date.now() + options.graceMs);
  const identitiesByKey = new Map<string, ProcessIdentity>();
  mergeIdentities(identitiesByKey, options.initialDescendants ?? []);
  let discoveryAvailable = true;
  let discoveredRows: ProcessTableRow[] = [];

  if (options.signalProcessGroup) {
    const rows = yield* discoverDescendantRows(rootProcessId, [], sweepDeadline);

    if (rows !== undefined) {
      discoveredRows = rows;
    } else {
      discoveryAvailable = false;
    }

    // Signal the group as soon as the table is read; the rows get their commands from the
    // revalidation query below, so no extra `ps` runs before SIGTERM.
    if (isDirectChildAlive(child)) sendSignal(-rootProcessId, 'SIGTERM');
  }

  const identities = [...identitiesByKey.values()];

  if (!discoveryAvailable) {
    // Without discovery only the group signal is left. Stop waiting once the group is gone
    // instead of sleeping out the whole grace; a live group is still killed when grace ends.
    while (Date.now() < graceDeadline && isProcessGroupAlive(rootProcessId)) {
      yield* Effect.sleep(Math.min(PROCESS_EXIT_POLL_INTERVAL_MS, graceDeadline - Date.now()));
    }

    yield* killGroupAndAwaitChild(child, rootProcessId);

    return result(identities, false);
  }

  const termTargets = yield* readSignalTargets(identities, discoveredRows, sweepDeadline);

  if (termTargets === undefined) {
    if (options.signalProcessGroup) yield* killGroupAndAwaitChild(child, rootProcessId);

    return result(identities, false, discoveredRows);
  }

  mergeIdentities(identitiesByKey, termTargets.described);
  const termMatches = termTargets.matches;
  signalIdentities(termMatches, 'SIGTERM');

  if (options.signalProcessGroup) {
    const snapshotsAvailable = yield* waitThroughTerminationGrace(
      rootProcessId,
      identitiesByKey,
      graceDeadline,
      sweepDeadline,
    );

    yield* killGroupAndAwaitChild(child, rootProcessId);

    if (!snapshotsAvailable) return result([...identitiesByKey.values()], false);
  } else {
    const normalExit = yield* pollSurvivors(termMatches, graceDeadline, sweepDeadline);

    if (!normalExit.complete) return result(termMatches, false);
    identitiesByKey.clear();
    mergeIdentities(identitiesByKey, normalExit.survivors);
  }

  const killCandidates = [...identitiesByKey.values()];
  const killMatches = yield* readMatchingIdentities(killCandidates, sweepDeadline);

  if (killMatches === undefined) return result(killCandidates, false);
  signalIdentities(killMatches, 'SIGKILL');
  const verified = yield* pollSurvivors(killMatches, sweepDeadline, sweepDeadline);

  return result(verified.survivors, verified.complete);
}, Effect.uninterruptible);

export {
  identityKey,
  killProcessTree,
  describeDescendantRows,
  listDescendantProcesses,
  observeProcessExit,
  observeProcessSnapshot,
  parseIdentitySnapshot,
  spawnInProcessGroup,
  type ProcessIdentity,
  type ProcessSnapshot,
  type ProcessCleanup,
};
