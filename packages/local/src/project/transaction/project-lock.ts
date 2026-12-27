import * as Effect from 'effect/Effect';
import * as Clock from 'effect/Clock';
import * as Exit from 'effect/Exit';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Schema from 'effect/Schema';
import { stripStruct, parseWithSchema } from '@attest/contracts';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { resolveContainedPath } from '../project-path.js';
import { ensureStateDirectory, STATE_DIRECTORY } from '../state-directory.js';
import {
  currentProcessOwner,
  inspectProcessOwner,
  processOwnerSchema,
} from '../../internal/process-presence.js';
import { syncPath } from '../../internal/sync-path.js';
import {
  anchoredCall,
  withAnchored,
  AnchoredCleanup,
  type AnchoredFileFailure,
  type AnchoredCleanupFailure,
} from '../../internal/open-anchored.js';
import { ProjectTransactionError } from './project-transaction-error.js';

type ProjectLockFailure = AnchoredFileFailure | AnchoredCleanupFailure | ProjectTransactionError;

/** Per-operation diagnostic annotation, retaining release uncertainty on primary Causes. */
class ProjectLockCleanup extends Context.Service<ProjectLockCleanup, Cause.Cause<Error>>()(
  'attest/ProjectLockCleanup',
) {}

/** Accumulates nested cleanup evidence instead of replacing an earlier diagnostic. */
const annotateProjectCleanup = <E>(primary: Cause.Cause<E>, cleanup: Cause.Cause<Error>) =>
  Cause.annotate(
    primary,
    Context.make(
      ProjectLockCleanup,
      Cause.combine(
        Context.getOrUndefined(Cause.annotations(primary), ProjectLockCleanup) ?? Cause.empty,
        cleanup,
      ),
    ),
    { overwrite: true },
  );

const PROJECT_LOCK_FILE = `${STATE_DIRECTORY}/project.lock`;

const PROJECT_LOCK_SCHEMA = 'attest.project-lock';

/** The lock file's contents: who owns the project mutation lock and how to prove it is stale. */
const projectLockSchema = stripStruct({
  created_at: Schema.String,
  ...processOwnerSchema.fields,
  owner_token: Schema.String,
  schema: Schema.Literal(PROJECT_LOCK_SCHEMA),
});

type ProjectLockMetadata = typeof projectLockSchema.Type;

type LockedOwner = {
  metadata: ProjectLockMetadata;
  identity: { dev: bigint; ino: bigint };
  path: string;
};

type LockEntry =
  { state: 'absent' } | { reason: string; state: 'invalid' } | (LockedOwner & { state: 'present' });

type ProjectLockConflict =
  | Exclude<LockEntry, { state: 'absent' | 'present' }>
  | (LockedOwner & { reason: string; state: 'live' | 'stale' | 'unknown' });

type ProjectLockHandle = LockedOwner & { root: string };

const LOCK_WAIT_MS = 2_000;

const OWNER_FILE = /^[a-f0-9-]{36}\.json$/iu;

const unsafeLockPath = () =>
  new ProjectTransactionError('project_invalid', 'Unsafe project lock path.', {
    file: PROJECT_LOCK_FILE,
  });

/** Resolves the parent without following a symlinked .attest directory. */
const projectLockPath = (root: string) =>
  resolveContainedPath(root, dirname(PROJECT_LOCK_FILE), {
    expect: 'directory',
    problem: unsafeLockPath,
  }).pipe(Effect.map((directory) => join(directory, basename(PROJECT_LOCK_FILE))));

const statLockEntry = (path: string) =>
  anchoredCall('lstat', path, () => lstat(path, { bigint: true })).pipe(
    Effect.catchIf(
      (error) => error.code === 'ENOENT',
      () => Effect.succeed(undefined),
    ),
  );

/** Reads the current generation without probing its process. */
const readProjectLock = Effect.fn('readProjectLock')(function* (root: string) {
  const path = yield* projectLockPath(root);
  const entry = yield* statLockEntry(path);
  const absent = { state: 'absent' } as const;

  if (entry === undefined) return absent;

  if (!entry.isDirectory()) {
    if (entry.isSymbolicLink()) return yield* Effect.fail(unsafeLockPath());

    return { state: 'invalid', reason: 'lock is not a directory' } as const;
  }

  const files = yield* anchoredCall('readdir', path, () => readdir(path)).pipe(
    Effect.catchIf(
      (error) => error.code === 'ENOENT',
      () => Effect.succeed([]),
    ),
  );

  if (files.length === 0) return absent;

  const [file] = files;

  if (files.length !== 1 || file === undefined || !OWNER_FILE.test(file))
    return { state: 'invalid', reason: 'lock directory contents are malformed' } as const;

  const ownerPath = join(path, file);

  const read = yield* Effect.exit(
    withAnchored(ownerPath, { kind: 'file', root: dirname(path) }, ({ handle, identity }) =>
      anchoredCall('readFile', ownerPath, () => handle.readFile('utf8')).pipe(
        Effect.map((raw) => ({ raw, identity })),
      ),
    ),
  );

  if (Exit.isFailure(read)) {
    const reason = read.cause.reasons.find(Cause.isFailReason);
    const cleanup = Context.getOrUndefined(Cause.annotations(read.cause), AnchoredCleanup);

    if (
      !Cause.hasDies(read.cause) &&
      !Cause.hasInterrupts(read.cause) &&
      cleanup === undefined &&
      reason &&
      'code' in reason.error &&
      reason.error.code === 'ENOENT'
    )
      return absent;

    return yield* Effect.failCause(
      Cause.map(
        read.cause,
        (cause) =>
          new ProjectTransactionError('project_locked', 'Could not inspect the project lock.', {
            file: PROJECT_LOCK_FILE,
            cause,
          }),
      ),
    );
  }

  const parsed = yield* Effect.try(() =>
    parseWithSchema(projectLockSchema, JSON.parse(read.value.raw)),
  ).pipe(Effect.orElseSucceed(() => undefined));

  if (parsed?.ok !== true || file !== `${parsed.value.owner_token}.json`)
    return { state: 'invalid', reason: 'lock metadata is malformed' } as const;

  return {
    state: 'present',
    metadata: parsed.value,
    identity: read.value.identity,
    path: ownerPath,
  } satisfies LockEntry;
});

/** Keeps unknown or live owners intact and tells the caller why it could not enter. */
const lockConflict = (inspection: ProjectLockConflict, now: number) => {
  const details = { lock_state: inspection.state, reason: inspection.reason };

  if (inspection.state === 'invalid')
    return new ProjectTransactionError('project_locked', 'The project lock is malformed.', {
      file: PROJECT_LOCK_FILE,
      hint: 'Inspect .attest/project.lock and remove it only after confirming no mutation is active.',
      details,
    });

  const { pid, hostname, created_at, owner_token } = inspection.metadata;
  const age = Math.max(0, Math.floor((now - Date.parse(created_at)) / 1_000));
  const path = join(PROJECT_LOCK_FILE, `${owner_token}.json`);

  const guidance =
    inspection.state === 'live'
      ? 'Wait for the owner to finish, then retry.'
      : `If you know it is gone, delete ${path} and retry.`;

  return new ProjectTransactionError(
    inspection.state === 'stale' ? 'project_lock_stale' : 'project_locked',
    `Project lock belongs to PID ${pid} on ${hostname} (${Number.isFinite(age) ? `${age}s old` : 'unknown age'}).`,
    { file: path, hint: guidance, details: { ...details, lock: inspection.metadata } },
  );
};

/** Removes one observed owner, leaving replacements and nonempty lock directories intact. */
const removeLockOwner = Effect.fn('removeLockOwner')(function* (
  owner: LockedOwner,
  directory: string,
) {
  const current = yield* statLockEntry(owner.path);

  if (current?.dev !== owner.identity.dev || current.ino !== owner.identity.ino) return;

  yield* anchoredCall('unlink', owner.path, () => unlink(owner.path)).pipe(
    Effect.catchIf(
      (error) => error.code === 'ENOENT' || error.code === 'EISDIR',
      () => Effect.void,
    ),
  );

  yield* anchoredCall('rmdir', directory, () => rmdir(directory)).pipe(
    Effect.catchIf(
      (error) => error.code === 'ENOENT' || error.code === 'ENOTEMPTY' || error.code === 'EEXIST',
      () => Effect.void,
    ),
  );
});

/** Gives a live owner time to publish and probes each observed generation only once. */
const waitUntilUnlocked = Effect.fn('waitUntilUnlocked')(function* (
  root: string,
  { reclaim = true, until }: { reclaim?: boolean; until?: number } = {},
) {
  const path = yield* projectLockPath(root);
  const deadline = until ?? (yield* Clock.currentTimeMillis) + LOCK_WAIT_MS;
  let waited = false;

  let prior:
    { token: string; state: Effect.Success<ReturnType<typeof inspectProcessOwner>> } | undefined;

  for (;;) {
    const entry = yield* readProjectLock(root);

    if (entry.state === 'absent') return waited;

    const now = yield* Clock.currentTimeMillis;

    if (entry.state === 'invalid') return yield* Effect.fail(lockConflict(entry, now));

    waited = true;

    if (prior?.token !== entry.metadata.owner_token) {
      prior = {
        token: entry.metadata.owner_token,
        state: yield* inspectProcessOwner(entry.metadata),
      };
    }

    if (prior.state === 'gone' && reclaim) {
      yield* removeLockOwner(entry, path).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectTransactionError(
              'project_lock_stale',
              'Could not reclaim the stale project lock.',
              {
                file: PROJECT_LOCK_FILE,
                hint: 'Check write access to the .attest directory, then retry.',
                cause,
              },
            ),
        ),
      );

      continue;
    }

    const remaining = deadline - (yield* Clock.currentTimeMillis);

    if (prior.state !== 'live' || remaining <= 0) {
      const reason =
        prior.state === 'gone'
          ? 'owner is gone'
          : prior.state === 'live'
            ? 'owner is live'
            : 'owner could not be verified';

      return yield* Effect.fail(
        lockConflict(
          {
            ...entry,
            state: prior.state === 'gone' ? 'stale' : prior.state,
            reason,
          },
          now,
        ),
      );
    }

    yield* Effect.sleep(Math.min(40, remaining));
  }
});

/** Atomically publishes a nonempty lock directory with a generation-specific owner file. */
const acquireProjectLock = Effect.fn('acquireProjectLock')(function* (
  root: string,
): Effect.fn.Return<ProjectLockHandle, ProjectLockFailure> {
  yield* ensureStateDirectory(root);
  const directory = yield* projectLockPath(root);
  const token = randomUUID();
  const stage = join(dirname(directory), `.project-lock-${token}.tmp`);
  const ownerFile = `${token}.json`;
  const stageOwner = join(stage, ownerFile);

  const metadata: ProjectLockMetadata = {
    schema: PROJECT_LOCK_SCHEMA,
    owner_token: token,
    ...(yield* currentProcessOwner()),
    created_at: new Date(yield* Clock.currentTimeMillis).toISOString(),
  };

  const until = (yield* Clock.currentTimeMillis) + LOCK_WAIT_MS;

  return yield* Effect.acquireUseRelease(
    anchoredCall('mkdir', stage, () => mkdir(stage, { mode: 0o700 })),
    () =>
      Effect.gen(function* () {
        yield* anchoredCall('writeFile', stageOwner, () =>
          writeFile(stageOwner, `${JSON.stringify(metadata)}\n`, { flag: 'wx', mode: 0o600 }),
        );
        yield* syncPath(stageOwner);
        yield* syncPath(stage);

        const identity = yield* anchoredCall('lstat', stageOwner, () =>
          lstat(stageOwner, { bigint: true }),
        );

        for (;;) {
          yield* waitUntilUnlocked(root, { reclaim: true, until });

          const published = yield* Effect.result(
            anchoredCall('rename', directory, () => rename(stage, directory)),
          );

          if (published._tag === 'Success') {
            return { identity, metadata, path: join(directory, ownerFile), root };
          }

          if (
            published.failure.code === 'ENOTEMPTY' ||
            published.failure.code === 'EEXIST' ||
            published.failure.code === 'ENOTDIR'
          ) {
            if ((yield* Clock.currentTimeMillis) < until) continue;

            return yield* Effect.fail(
              new ProjectTransactionError(
                'project_locked',
                'Another process acquired the project lock.',
                {
                  file: PROJECT_LOCK_FILE,
                  cause: published.failure,
                },
              ),
            );
          }

          return yield* Effect.fail(
            new ProjectTransactionError(
              'project_transaction_failed',
              'Could not publish the project lock.',
              {
                file: PROJECT_LOCK_FILE,
                cause: published.failure,
              },
            ),
          );
        }
      }),
    () =>
      anchoredCall('rm', stage, () => rm(stage, { recursive: true, force: true })).pipe(
        Effect.orElseSucceed(() => undefined),
      ),
  );
}, Effect.uninterruptible);

/** Confirms the held generation before mutating beneath the project lock. */
const confirmLockOwner = Effect.fn('confirmLockOwner')(function* (lock: ProjectLockHandle) {
  const inspection = yield* readProjectLock(lock.root);

  if (
    inspection.state === 'absent' ||
    inspection.state === 'invalid' ||
    inspection.metadata.owner_token !== lock.metadata.owner_token ||
    inspection.identity.dev !== lock.identity.dev ||
    inspection.identity.ino !== lock.identity.ino
  ) {
    return yield* Effect.fail(
      new ProjectTransactionError('project_locked', 'Project lock ownership changed.', {
        file: PROJECT_LOCK_FILE,
        details: { lock_state: inspection.state },
      }),
    );
  }
});

/** Releases the current generation after confirming its token and inode. */
const releaseProjectLock = Effect.fn('releaseProjectLock')(function* (lock: ProjectLockHandle) {
  yield* confirmLockOwner(lock);
  const directory = dirname(lock.path);
  yield* removeLockOwner(lock, directory);
  yield* syncPath(dirname(directory));
}, Effect.uninterruptible);

/** Registers lock release immediately and preserves primary failure, defect and interruption. */
const withProjectLock = Effect.fn('withProjectLock')(function* <A, E extends Error>(
  root: string,
  use: (lock: ProjectLockHandle) => Effect.Effect<A, E>,
  evidence: (value: A) => Record<string, string | boolean> = () => ({}),
) {
  let cleanup: Exit.Exit<unknown, Error> = Exit.void;

  const primary = yield* Effect.exit(
    Effect.acquireUseRelease(
      acquireProjectLock(root),
      (lock) => Effect.suspend(() => use(lock)),
      (lock) =>
        Effect.gen(function* () {
          cleanup = yield* Effect.exit(releaseProjectLock(lock));
        }),
    ),
  );

  if (Exit.isFailure(cleanup)) {
    if (Exit.isFailure(primary))
      return yield* Effect.failCause(annotateProjectCleanup(primary.cause, cleanup.cause));

    const details = evidence(primary.value);

    return yield* Effect.fail(
      new ProjectTransactionError(
        details.committed === true ? 'project_saved_cleanup_failed' : 'project_transaction_failed',
        'Project operation completed but lock release failed.',
        {
          details: { ...details, lock_released: false },
          cause: { primary, cleanup: cleanup.cause },
        },
      ),
    );
  }

  return yield* primary;
}, Effect.uninterruptible);

export {
  PROJECT_LOCK_FILE,
  PROJECT_LOCK_SCHEMA,
  confirmLockOwner,
  withProjectLock,
  ProjectLockCleanup,
  annotateProjectCleanup,
  waitUntilUnlocked,
  type ProjectLockHandle,
  type ProjectLockMetadata,
};
