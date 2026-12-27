import { type ChildProcess, type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Exit from 'effect/Exit';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';

import type { ContractWarning } from '@tasdiq/contracts';

import { errnoCode } from './errno-code.js';

/** Retains a failed ps release without replacing the observation's primary Cause. */
class ProcessObservationCleanup extends Context.Service<
  ProcessObservationCleanup,
  Cause.Cause<never>
>()('tasdiq/executor/ProcessObservationCleanup') {}

const PROCESS_EXIT_POLL_INTERVAL_MS = 25;

const PROCESS_SNAPSHOT_TIMEOUT_MS = 2000;

const OBSERVER_CLOSE_TIMEOUT_MS = 100;

const SWEEP_DEADLINE_MS = 5000;

const PROCESS_TABLE_ARGS = ['-Ao', 'pid=,ppid=,lstart=,comm='];

type ProcessIdentity = {
  processId: number;
  startedAt: string;
  command: string;
};

/** Separates an unavailable observation from an observed empty descendant set. */
type ProcessSnapshot = {
  identities: ProcessIdentity[];
  available: boolean;
  stopped?: true;
};

/** Cleanup is confirmed only when observation succeeded and no known descendant survives. */
type ProcessCleanup = {
  unreapedProcessIds: number[];
  cleanupConfirmed: boolean;
  observerMissing?: true;
};

type ProcessExitReceipt = { at?: number };

const ownedProcessExit = new WeakMap<ChildProcess, ProcessExitReceipt>();

let missingObserverPath: string | undefined;

type ProcessRow = ProcessIdentity & { parentProcessId: number };

const PROCESS_ROW_PATTERN =
  /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+?)\s*$/;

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
  const searchPath = process.env.PATH ?? '';

  if (searchPath === missingObserverPath) return undefined;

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

      const error = (cause: Error): void => {
        if (errnoCode(cause) === 'ENOENT') missingObserverPath = searchPath;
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

      // Extend the same lookup on a busy Mac, while a stop request can wake it at once.
      const listing = Effect.interruptible(Deferred.await(completion));

      const observe =
        options.terminationRequested === undefined
          ? Effect.timeoutOption(listing, timeoutMs)
          : Effect.raceFirst(
              Effect.timeoutOption(
                listing,
                Math.max(0, deadline - Date.now() - OBSERVER_CLOSE_TIMEOUT_MS),
              ),
              Deferred.await(options.terminationRequested).pipe(
                Effect.as(Option.none<string | undefined>()),
                Effect.interruptible,
              ),
            );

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

const parseProcessRows = (snapshotText: string): ProcessRow[] => {
  return snapshotText.split('\n').flatMap((line) => {
    const match = PROCESS_ROW_PATTERN.exec(line);

    if (match === null) {
      return [];
    }

    const processId = Number(match[1]);
    const parentProcessId = Number(match[2]);
    const startedAt = match[3];
    const command = match[4];

    if (
      !Number.isSafeInteger(processId) ||
      !Number.isSafeInteger(parentProcessId) ||
      startedAt === undefined ||
      command === undefined
    ) {
      return [];
    }

    return [{ processId, parentProcessId, startedAt, command }];
  });
};

/**
 * Parses one ps fixture into the complete descendant closure without performing I/O. Identity is
 * retained for best-effort PID-reuse detection before descendant signalling.
 */
const parseProcessSnapshot = (snapshotText: string, rootProcessId: number): ProcessIdentity[] => {
  const childRowsByParent = new Map<number, ProcessRow[]>();

  for (const row of parseProcessRows(snapshotText)) {
    const childRows = childRowsByParent.get(row.parentProcessId) ?? [];
    childRows.push(row);
    childRowsByParent.set(row.parentProcessId, childRows);
  }

  const descendants: ProcessIdentity[] = [];
  const visitedProcessIds = new Set([rootProcessId]);
  const pendingParentProcessIds = [rootProcessId];

  for (let index = 0; index < pendingParentProcessIds.length; index += 1) {
    const parentProcessId = pendingParentProcessIds[index];
    const childRows = childRowsByParent.get(parentProcessId ?? -1) ?? [];

    for (const childRow of childRows) {
      if (visitedProcessIds.has(childRow.processId)) {
        continue;
      }

      visitedProcessIds.add(childRow.processId);
      descendants.push({
        processId: childRow.processId,
        startedAt: childRow.startedAt,
        command: childRow.command,
      });
      pendingParentProcessIds.push(childRow.processId);
    }
  }

  return descendants;
};

/** Observes descendants without interpreting an unavailable listing as an empty process tree. */
const observeProcessSnapshot = Effect.fn('process.listDescendantProcesses')(function* (
  rootProcessId: number,
  terminationRequested?: Deferred.Deferred<void>,
): Effect.fn.Return<ProcessSnapshot> {
  const timeoutMs =
    process.platform === 'darwin' && terminationRequested
      ? SWEEP_DEADLINE_MS
      : PROCESS_SNAPSHOT_TIMEOUT_MS;

  const snapshotText = yield* readProcessListing(PROCESS_TABLE_ARGS, Date.now() + timeoutMs, {
    terminationRequested,
  });

  const stopped =
    snapshotText === undefined &&
    terminationRequested !== undefined &&
    Deferred.isDoneUnsafe(terminationRequested);

  return {
    identities: snapshotText === undefined ? [] : parseProcessSnapshot(snapshotText, rootProcessId),
    available: snapshotText !== undefined,
    stopped: stopped ? true : undefined,
  };
});

const listDescendantProcesses = observeProcessSnapshot;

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

/** Revalidates pid, start time and command before any descendant signal. */
const readMatchingIdentities = Effect.fn('process.readMatchingIdentities')(function* (
  identities: readonly ProcessIdentity[],
  deadline: number,
): Effect.fn.Return<ProcessIdentity[] | undefined> {
  if (identities.length === 0) {
    return [];
  }

  const queriedIds = [...new Set(processIds(identities))];

  const snapshotText = yield* readProcessListing(
    ['-o', 'pid=,lstart=,comm=', '-p', queriedIds.join(',')],
    deadline,
    { emptyWhenNoMatch: true },
  );

  if (snapshotText === undefined) {
    return undefined;
  }

  const currentByProcessId = new Map(
    parseIdentitySnapshot(snapshotText).map((identity) => [identity.processId, identity]),
  );

  return identities.filter((identity) => {
    const current = currentByProcessId.get(identity.processId);

    return current?.startedAt === identity.startedAt && current.command === identity.command;
  });
});

/** Finds descendants of the owned root and every previously tracked child. */
const discoverDescendants = Effect.fn('process.discoverDescendants')(function* (
  rootProcessId: number,
  knownIdentities: readonly ProcessIdentity[],
  deadline: number,
): Effect.fn.Return<ProcessIdentity[] | undefined> {
  const snapshotText = yield* readProcessListing(PROCESS_TABLE_ARGS, deadline);

  if (snapshotText === undefined) {
    return undefined;
  }

  const roots = [rootProcessId, ...knownIdentities.map(({ processId }) => processId)];

  return roots.flatMap((processId) => parseProcessSnapshot(snapshotText, processId));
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
    const discovered = yield* discoverDescendants(rootProcessId, identities, sweepDeadline);

    if (discovered === undefined) {
      return false;
    }

    const newIdentities = discovered.filter(
      (identity) => !identitiesByKey.has(identityKey(identity)),
    );

    mergeIdentities(identitiesByKey, newIdentities);

    const survivors = yield* readMatchingIdentities([...identitiesByKey.values()], sweepDeadline);

    if (survivors === undefined) {
      return false;
    }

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

const signalIdentities = (identities: readonly ProcessIdentity[], signal: NodeJS.Signals): void => {
  for (const identity of identities) sendSignal(identity.processId, signal);
};

const runGroups = new Map<string, Set<ChildProcess>>();

/** Tracks only process groups spawned with the active run's immutable ID. */
const retainRunGroup = (runId: string | undefined, child: ChildProcess): void => {
  const groups = runId === undefined ? undefined : runGroups.get(runId);
  const pid = child.pid;

  if (groups === undefined || pid === undefined) return;

  groups.add(child);
  child.once('close', () => {
    try {
      if (!isProcessGroupAlive(pid)) groups.delete(child);
    } catch {
      // Preserve uncertain ownership for a later forced stop.
    }
  });
};

/** Opens, force-stops, or releases one run's process group registry. */
const controlRunProcessGroups = Effect.fn('process.controlRunProcessGroups')(function* (
  runId: string,
  action: 'acquire' | 'force' | 'release',
) {
  if (action === 'acquire') {
    runGroups.set(runId, new Set());

    return;
  }

  if (action === 'release') {
    runGroups.delete(runId);

    return;
  }

  const groups = runGroups.get(runId);

  if (groups === undefined) return;

  for (const child of groups) {
    const exitedAt = ownedProcessExit.get(child)?.at;
    const pid = child.pid;

    if (pid === undefined || !isProcessGroupAlive(pid)) continue;

    const owned =
      exitedAt === undefined
        ? isDirectChildAlive(child)
        : ((yield* readExitedGroup(pid, exitedAt, Date.now() + SWEEP_DEADLINE_MS))?.length ?? 0) >
          0;

    if (owned) sendSignal(-pid, 'SIGKILL');
  }
});

/** Starts a CLI agent in its own process group for best-effort macOS/Linux tree containment. */
const spawnInProcessGroup = (
  command: readonly string[],
  options: { cwd: string; env: Record<string, string> },
): ChildProcessWithoutNullStreams => {
  const [executable, ...argumentsList] = command;

  if (executable === undefined) {
    throw new TypeError('CLI agent command must contain an executable');
  }

  const child = spawn(executable, argumentsList, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const receipt: ProcessExitReceipt = {};
  ownedProcessExit.set(child, receipt);
  child.once('exit', () => {
    receipt.at = Date.now();
  });
  retainRunGroup(options.env.TASDIQ_RUN_ID, child);

  return child;
};

/** Finds surviving members of the original group after its leader has exited. */
const readExitedGroup = Effect.fn('process.readExitedGroup')(function* (
  group: number,
  exitedAt: number,
  deadline: number,
): Effect.fn.Return<ProcessIdentity[] | undefined> {
  const listing = yield* readProcessListing(['-Ao', 'pgid=,stat=,pid=,lstart=,comm='], deadline);

  if (listing === undefined) return undefined;

  const identities: ProcessIdentity[] = [];

  for (const line of listing.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/u.exec(line);

    if (Number(match?.[1]) !== group || match?.[3] === undefined) continue;

    const [identity] = parseIdentitySnapshot(match[3]);

    if (identity === undefined) continue;

    // The original leader is reaped. A leader now at this PID belongs to a different group.
    if (identity.processId === group) return undefined;

    if (!match[2]?.startsWith('Z') && Date.parse(identity.startedAt) <= exitedAt)
      identities.push(identity);
  }

  return identities;
});

/** Describes uncertainty without treating missing process observations as surviving identities. */
const processCleanupWarnings = (cleanup: ProcessCleanup, label: string): ContractWarning[] => {
  if (cleanup.cleanupConfirmed) return [];

  const warnings: ContractWarning[] = [];

  if (cleanup.observerMissing)
    warnings.push({
      code: 'process_observer_missing',
      path: '/transport',
      message: 'Tasdiq could not find ps on PATH to verify process cleanup.',
    });

  if (!cleanup.observerMissing || cleanup.unreapedProcessIds.length > 0) {
    const pids = cleanup.unreapedProcessIds;

    const doubt =
      pids.length > 0
        ? `${label} may have left processes running: ${pids.join(', ')}.`
        : `${label} may have left a process running. Tasdiq could not list the processes to check, which happens on a busy machine.`;

    warnings.push({
      code: 'process_cleanup_unconfirmed',
      path: '/transport',
      message: `${doubt} Any answer Tasdiq received was kept and is unchanged.`,
    });
  }

  return warnings;
};

/**
 * Performs the hardened best-effort cleanup sweep required by docs/specs/agent-contract.md on every
 * terminal path. Batched identity checks are best-effort detection that reduces PID-reuse risk;
 * same-second same-command reuse and check-to-kill races remain possible. Verified survivors and
 * candidates left when the sweep deadline expires are returned for diagnostics.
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

  const result = (identities: readonly ProcessIdentity[], available = true): ProcessCleanup => {
    const cleanupConfirmed =
      available && options.initialObservationAvailable !== false && identities.length === 0;

    const cleanup: ProcessCleanup = {
      unreapedProcessIds: [...new Set(processIds(identities))],
      cleanupConfirmed,
    };

    if (!cleanupConfirmed && missingObserverPath === (process.env.PATH ?? ''))
      cleanup.observerMissing = true;

    return cleanup;
  };

  const killGroupIfAlive = (): void => {
    if (isDirectChildAlive(child)) sendSignal(-rootProcessId, 'SIGKILL');
  };

  const sweepDeadline = Date.now() + options.graceMs + SWEEP_DEADLINE_MS;
  const exitedAt = ownedProcessExit.get(child)?.at;
  const identitiesByKey = new Map<string, ProcessIdentity>();
  mergeIdentities(identitiesByKey, options.initialDescendants ?? []);
  let discoveryAvailable = true;

  if (options.signalProcessGroup) {
    const latestDescendants = yield* discoverDescendants(rootProcessId, [], sweepDeadline);

    if (latestDescendants !== undefined) {
      mergeIdentities(identitiesByKey, latestDescendants);
    } else {
      discoveryAvailable = false;
    }

    if (isDirectChildAlive(child)) sendSignal(-rootProcessId, 'SIGTERM');
  }

  let exitedGroupAvailable = true;

  if (exitedAt !== undefined && isProcessGroupAlive(rootProcessId)) {
    const observed = yield* readExitedGroup(rootProcessId, exitedAt, sweepDeadline);
    exitedGroupAvailable = observed !== undefined;

    if (observed !== undefined) mergeIdentities(identitiesByKey, observed);
  }

  const graceDeadline = Math.min(sweepDeadline, Date.now() + options.graceMs);
  const identities = [...identitiesByKey.values()];

  if (!discoveryAvailable && identities.length === 0) {
    // Without discovery only the group signal is left. Stop waiting once the group is gone
    // instead of sleeping out the whole grace; a live group is still killed when grace ends.
    while (Date.now() < graceDeadline && isProcessGroupAlive(rootProcessId)) {
      yield* Effect.sleep(Math.min(PROCESS_EXIT_POLL_INTERVAL_MS, graceDeadline - Date.now()));
    }

    killGroupIfAlive();

    return result(identities, false);
  }

  const termMatches = yield* readMatchingIdentities(identities, sweepDeadline);

  if (termMatches === undefined) {
    if (options.signalProcessGroup) killGroupIfAlive();

    return result(identities, false);
  }

  signalIdentities(termMatches, 'SIGTERM');

  if (options.signalProcessGroup) {
    const snapshotsAvailable = yield* waitThroughTerminationGrace(
      rootProcessId,
      identitiesByKey,
      graceDeadline,
      sweepDeadline,
    );

    killGroupIfAlive();

    if (!snapshotsAvailable) return result([...identitiesByKey.values()], false);
  } else {
    // Once grace has elapsed, save the remaining observation budget for the pre-KILL identity check.
    const normalExit =
      Date.now() < graceDeadline
        ? yield* pollSurvivors(termMatches, graceDeadline, sweepDeadline)
        : { survivors: termMatches, complete: true };

    if (!normalExit.complete) return result(termMatches, false);
    identitiesByKey.clear();
    mergeIdentities(identitiesByKey, normalExit.survivors);
  }

  const reapedAt = ownedProcessExit.get(child)?.at;

  if (options.signalProcessGroup && reapedAt !== undefined && isProcessGroupAlive(rootProcessId)) {
    const observed = yield* readExitedGroup(rootProcessId, reapedAt, sweepDeadline);

    if (observed === undefined) exitedGroupAvailable = false;
    else mergeIdentities(identitiesByKey, observed);
  }

  const killCandidates = [...identitiesByKey.values()];
  const killMatches = yield* readMatchingIdentities(killCandidates, sweepDeadline);

  if (killMatches === undefined) return result(killCandidates, false);
  signalIdentities(killMatches, 'SIGKILL');
  const verified = yield* pollSurvivors(killMatches, sweepDeadline, sweepDeadline);

  return result(
    verified.survivors,
    verified.complete && discoveryAvailable && exitedGroupAvailable,
  );
}, Effect.uninterruptible);

export {
  controlRunProcessGroups,
  identityKey,
  killProcessTree,
  listDescendantProcesses,
  observeProcessSnapshot,
  parseIdentitySnapshot,
  parseProcessSnapshot,
  processCleanupWarnings,
  spawnInProcessGroup,
  type ProcessIdentity,
  type ProcessSnapshot,
  type ProcessCleanup,
};
