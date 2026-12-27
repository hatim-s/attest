import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Schema from 'effect/Schema';
import { stripStruct, parseWithSchema } from '@attest/contracts';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { resolveContainedPath } from '../project-path.js';
import { isProcessPresent, processStartIdentity } from '../../internal/process-presence.js';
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

const PROJECT_LOCK_FILE = '.attest/project.lock';

const PROJECT_LOCK_SCHEMA = 'attest.project-lock';

/** The lock file's contents: who owns the project mutation lock and how to prove it is stale. */
const projectLockSchema = stripStruct({
  created_at: Schema.String,
  hostname: Schema.String,
  owner_token: Schema.String,
  pid: Schema.Finite.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
  ).check(Schema.isGreaterThan(0)),
  process_start_identity: Schema.NullOr(Schema.String),
  schema: Schema.Literal(PROJECT_LOCK_SCHEMA),
});

type ProjectLockMetadata = typeof projectLockSchema.Type;

type LockedOwner = {
  metadata: ProjectLockMetadata;
  identity: { dev: bigint; ino: bigint };
  path: string;
};

type ProjectLockInspection =
  | { state: 'absent' }
  | { reason: string; state: 'invalid' }
  | (LockedOwner & { reason: string; state: 'live' | 'stale' | 'unknown' });

type ProjectLockHandle = LockedOwner & { root: string };

const LOCK_WAIT_MS = 2_000;

const OWNER_FILE = /^[a-f0-9-]{36}\.json$/iu;

const unsafeLockPath = () =>
  new ProjectTransactionError('project_invalid', 'Unsafe project lock path.', {
    path: PROJECT_LOCK_FILE,
  });

/** Resolves the parent without following a symlinked .attest directory. */
const projectLockPath = (root: string, createDirectories = false) =>
  resolveContainedPath(root, dirname(PROJECT_LOCK_FILE), {
    createDirectories,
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

/** Reads a single anchored owner, including the regular file used by earlier builds. */
const inspectProjectLock = Effect.fn('inspectProjectLock')(function* (root: string) {
  const path = yield* projectLockPath(root);
  const entry = yield* statLockEntry(path);
  const absent = { state: 'absent' } as const;

  if (entry === undefined) return absent;
  let ownerPath = path;

  if (entry.isDirectory()) {
    const files = yield* anchoredCall('readdir', path, () => readdir(path)).pipe(
      Effect.catchIf(
        (error) => error.code === 'ENOENT',
        () => Effect.succeed([]),
      ),
    );

    if (files.length === 0) return absent;
    const [file] = files;

    if (files.length !== 1 || file === undefined || !OWNER_FILE.test(file)) {
      return { state: 'invalid', reason: 'lock directory contents are malformed' } as const;
    }

    ownerPath = join(path, file);
  } else if (!entry.isFile()) return yield* Effect.fail(unsafeLockPath());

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
            path: PROJECT_LOCK_FILE,
            cause,
          }),
      ),
    );
  }

  const parsed = yield* Effect.try(() =>
    parseWithSchema(projectLockSchema, JSON.parse(read.value.raw)),
  ).pipe(Effect.orElseSucceed(() => undefined));

  if (
    parsed?.ok !== true ||
    (entry.isDirectory() && basename(ownerPath) !== `${parsed.value.owner_token}.json`)
  ) {
    return { state: 'invalid', reason: 'lock metadata is malformed' } as const;
  }

  const metadata = parsed.value;
  const owner = { metadata, identity: read.value.identity, path: ownerPath };

  if (metadata.hostname !== hostname()) {
    return { ...owner, state: 'unknown', reason: 'owner is on another host' } as const;
  }

  const present = yield* isProcessPresent(metadata.pid).pipe(Effect.orElseSucceed(() => true));

  if (!present)
    return { ...owner, state: 'stale', reason: 'owner process no longer exists' } as const;

  // Old regular-file locks used the caller's locale and timezone to format start times.
  if (metadata.process_start_identity !== null && entry.isDirectory()) {
    const current = yield* processStartIdentity(metadata.pid);

    if (current !== undefined && current !== metadata.process_start_identity) {
      return { ...owner, state: 'stale', reason: 'owner PID was reused' } as const;
    }
  }

  const current = yield* statLockEntry(ownerPath);

  if (current?.dev !== owner.identity.dev || current.ino !== owner.identity.ino) return absent;

  return { ...owner, state: 'live', reason: 'owner process is present' } as const;
});

/** Keeps unknown or live owners intact and tells the caller why it could not enter. */
const lockConflict = (inspection: Exclude<ProjectLockInspection, { state: 'absent' }>) => {
  const details = { lock_state: inspection.state, reason: inspection.reason };
  const metadata = inspection.state === 'invalid' ? undefined : inspection.metadata;

  return new ProjectTransactionError(
    inspection.state === 'stale' ? 'project_lock_stale' : 'project_locked',
    inspection.state === 'stale'
      ? 'The project lock is stale.'
      : inspection.state === 'invalid'
        ? 'The project lock is malformed.'
        : 'The project is locked by another process.',
    {
      path: PROJECT_LOCK_FILE,
      details: metadata === undefined ? details : { ...details, lock: metadata },
    },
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

  if (owner.path !== directory) {
    yield* anchoredCall('rmdir', directory, () => rmdir(directory)).pipe(
      Effect.catchIf(
        (error) => error.code === 'ENOENT' || error.code === 'ENOTEMPTY' || error.code === 'EEXIST',
        () => Effect.void,
      ),
    );
  }
});

/** Gives an active local transaction time to finish and reclaims only proven dead owners. */
const waitForProjectLock = Effect.fn('waitForProjectLock')(function* (
  root: string,
  recover = true,
  until = performance.now() + LOCK_WAIT_MS,
) {
  const path = yield* projectLockPath(root);

  for (;;) {
    const inspection = yield* inspectProjectLock(root);

    if (inspection.state === 'absent') return;

    if (inspection.state === 'stale' && recover) {
      yield* removeLockOwner(inspection, path).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectTransactionError(
              'project_lock_stale',
              'Could not reclaim the stale project lock.',
              {
                path: PROJECT_LOCK_FILE,
                hint: 'Check write access to the .attest directory, then retry.',
                cause,
              },
            ),
        ),
      );

      continue;
    }

    const remaining = until - performance.now();

    if (inspection.state !== 'live' || remaining <= 0)
      return yield* Effect.fail(lockConflict(inspection));

    yield* Effect.sleep(Math.min(40, remaining));
  }
});

/** Atomically publishes a nonempty lock directory with a generation-specific owner file. */
const acquireProjectLock = Effect.fn('acquireProjectLock')(function* (
  root: string,
): Effect.fn.Return<ProjectLockHandle, ProjectLockFailure> {
  const directory = yield* projectLockPath(root, true);
  const token = randomUUID();
  const stage = join(dirname(directory), `.project-lock-${token}.tmp`);
  const ownerFile = `${token}.json`;
  const stageOwner = join(stage, ownerFile);

  const metadata: ProjectLockMetadata = {
    schema: PROJECT_LOCK_SCHEMA,
    owner_token: token,
    pid: process.pid,
    hostname: hostname(),
    created_at: new Date().toISOString(),
    process_start_identity: (yield* processStartIdentity(process.pid)) ?? null,
  };

  const until = performance.now() + LOCK_WAIT_MS;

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
          yield* waitForProjectLock(root, true, until);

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
            if (performance.now() < until) continue;

            return yield* Effect.fail(
              new ProjectTransactionError(
                'project_locked',
                'Another process acquired the project lock.',
                {
                  path: PROJECT_LOCK_FILE,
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
                path: PROJECT_LOCK_FILE,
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

/** Releases the current generation after confirming its token and inode. */
const releaseProjectLock = Effect.fn('releaseProjectLock')(function* (lock: ProjectLockHandle) {
  const inspection = yield* inspectProjectLock(lock.root);

  if (
    inspection.state === 'absent' ||
    inspection.state === 'invalid' ||
    inspection.metadata.owner_token !== lock.metadata.owner_token ||
    inspection.identity.dev !== lock.identity.dev ||
    inspection.identity.ino !== lock.identity.ino
  ) {
    return yield* Effect.fail(
      new ProjectTransactionError('project_locked', 'Project lock ownership changed.', {
        path: PROJECT_LOCK_FILE,
        details: { lock_state: inspection.state },
      }),
    );
  }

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
  acquireProjectLock,
  inspectProjectLock,
  releaseProjectLock,
  withProjectLock,
  ProjectLockCleanup,
  annotateProjectCleanup,
  waitForProjectLock,
  type ProjectLockHandle,
  type ProjectLockMetadata,
};
