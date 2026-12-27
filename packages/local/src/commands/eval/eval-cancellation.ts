import { finishWithRelease } from '../../internal/lifecycle-cause.js';
import * as Fiber from 'effect/Fiber';
import type * as Scope from 'effect/Scope';
import * as Effect from 'effect/Effect';
import { evalCancelRequestSchema, parseWithSchema, stripStruct } from '@attest/contracts';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as Schema from 'effect/Schema';

import { errnoCode } from '../../internal/errno-code.js';
import { isProcessPresent, processStartIdentity } from '../../internal/process-presence.js';
import { resolveContainedPath } from '../../project/project-path.js';
import { LocalError } from '../../errors/index.js';
import { CancellationRegistry } from './eval-cancellation-registry.js';
import { prepareEvalProjectFile } from './eval-project-path.js';

const EVAL_REGISTRY_DIRECTORY = join('.attest', 'eval-runs');

const evalRegistryRecordSchema = stripStruct({
  pid: Schema.Finite.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
  ).check(Schema.isGreaterThan(0)),
  run_id: Schema.String,
  hostname: Schema.optional(Schema.String),
  process_start_identity: Schema.optional(Schema.String),
  token: Schema.String.check(Schema.isMinLength(1)),
});

type EvalRegistryRecord = typeof evalRegistryRecordSchema.Type;

type EvalRegistryHandle = {
  path: string;
  requestPath: string;
  record: EvalRegistryRecord;
  signal: AbortSignal;
  stopPolling: Effect.Effect<void>;
};

const evalCancellationRequestSchema = stripStruct({ run_id: Schema.String, token: Schema.String });

type EvalCancellationRequest = typeof evalCancellationRequestSchema.Type;

const registryOwnershipSchema = stripStruct({ token: Schema.String });

/** Joins one filesystem operation before cancellation can release its ownership. */
const registryIO = <A>(operation: () => Promise<A>) =>
  Effect.uninterruptible(
    Effect.tryPromise({
      try: operation,
      catch: (cause) =>
        new LocalError('run_failed', 'Eval cancellation registry operation failed.', { cause }),
    }),
  );

/** Publishes and cleans the exclusively created stage while retaining every release Exit. */
const publishRegistryFile = (temporaryPath: string, path: string, contents: string) =>
  Effect.uninterruptible(
    Effect.gen(function* () {
      let created = false;

      const primary = yield* Effect.exit(
        Effect.gen(function* () {
          yield* registryIO(() =>
            writeFile(temporaryPath, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 }),
          );
          created = true;
          yield* registryIO(() => rename(temporaryPath, path));
          created = false;
        }),
      );

      const cleanup = yield* Effect.exit(
        created ? registryIO(() => unlink(temporaryPath)) : Effect.void,
      );

      return yield* finishWithRelease(primary, [cleanup]);
    }),
  );

const registryKey = (projectRoot: string, runId: string): string => `${projectRoot}\0${runId}`;

/** Publishes one atomic active-run record that can be safely addressed by a separate CLI process. */
const registerEvalRun = Effect.fn('registerEvalRun')(function* (
  projectRoot: string,
  runId: string,
): Effect.fn.Return<EvalRegistryHandle, LocalError, CancellationRegistry | Scope.Scope> {
  const localControllers = yield* CancellationRegistry;

  const path = yield* prepareEvalProjectFile(
    projectRoot,
    join(EVAL_REGISTRY_DIRECTORY, `${runId}.json`),
    {
      createDirectories: true,
      errorCode: 'run_failed',
      message: 'The eval cancellation registry is unsafe.',
    },
  );

  const directory = dirname(path);

  const record: EvalRegistryRecord = {
    pid: process.pid,
    hostname: hostname(),
    process_start_identity: yield* processStartIdentity(process.pid),
    run_id: runId,
    token: randomUUID(),
  };

  const requestPath = join(directory, `${runId}.cancel.json`);
  const temporaryPath = join(directory, `.${runId}.${record.token}.tmp`);

  yield* publishRegistryFile(temporaryPath, path, `${JSON.stringify(record)}\n`).pipe(
    Effect.mapError(
      (error) =>
        new LocalError('run_failed', 'Could not publish the eval cancellation registry.', {
          path: EVAL_REGISTRY_DIRECTORY,
          cause: error.cause,
        }),
    ),
  );

  const controller = new AbortController();
  const key = registryKey(projectRoot, runId);
  localControllers.set(key, { controller, token: record.token });

  const poll = Effect.gen(function* () {
    while (!controller.signal.aborted) {
      yield* Effect.sleep(25);

      const contents = yield* registryIO(() => readFile(requestPath, 'utf8')).pipe(
        Effect.orElseSucceed(() => undefined),
      );

      if (contents === undefined) continue;

      const parsed = yield* Effect.try(() =>
        parseWithSchema(evalCancellationRequestSchema, JSON.parse(contents)),
      ).pipe(Effect.orElseSucceed(() => undefined));

      if (parsed?.ok && parsed.value.run_id === runId && parsed.value.token === record.token)
        controller.abort(new Error(`Eval run ${runId} was cancelled.`));
    }
  });

  const fiber = yield* Effect.forkScoped(Effect.interruptible(poll));

  return {
    path,
    requestPath,
    record,
    signal: controller.signal,
    stopPolling: Effect.gen(function* () {
      yield* Fiber.interrupt(fiber);
      const local = localControllers.get(key);

      if (local?.token === record.token) localControllers.delete(key);
    }),
  };
}, Effect.uninterruptible);

/** Removes only the registry generation observed by the caller. */
const removeEvalRegistryRecord = Effect.fn('removeEvalRegistryRecord')(function* (
  path: string,
  token: string,
) {
  const contents = yield* registryIO(() => readFile(path, 'utf8')).pipe(
    Effect.catchIf(
      (error) => errnoCode(error.cause) === 'ENOENT',
      () => Effect.succeed(undefined),
    ),
  );

  if (contents === undefined) return;

  const current = yield* Effect.try({
    try: () => parseWithSchema(registryOwnershipSchema, JSON.parse(contents)),
    catch: (cause) =>
      new LocalError('run_failed', 'Could not read eval registry ownership.', { cause }),
  });

  if (!current.ok || current.value.token !== token) return;

  const requestPath = join(dirname(path), `${basename(path, '.json')}.cancel.json`);

  for (const entry of [path, requestPath]) {
    yield* registryIO(() => unlink(entry)).pipe(
      Effect.catchIf(
        (error) => errnoCode(error.cause) === 'ENOENT',
        () => Effect.void,
      ),
    );
  }
}, Effect.uninterruptible);

/** Stops polling and releases the durable registry once the run is terminal. */
const unregisterEvalRun = (handle: EvalRegistryHandle) =>
  Effect.andThen(handle.stopPolling, removeEvalRegistryRecord(handle.path, handle.record.token));

/** Releases in-process cancellation resources while retaining uncertain durable ownership. */
const detachEvalRun = (handle: EvalRegistryHandle): Effect.Effect<void> => handle.stopPolling;

// BOUNDARY: Cancellation registry JSON is untrusted disk input; validate every record field before checking process ownership.
const parseRegistryRecord = (value: unknown, runId: string): EvalRegistryRecord | undefined => {
  const parsed = parseWithSchema(evalRegistryRecordSchema, value);

  return parsed.ok && parsed.value.run_id === runId ? parsed.value : undefined;
};

/** Checks whether the registered process is gone without treating a slow identity check as proof. */
const ownerIsGone = Effect.fn('ownerIsGone')(function* (record: EvalRegistryRecord) {
  if (record.hostname !== undefined && record.hostname !== hostname()) return false;
  const present = yield* isProcessPresent(record.pid).pipe(Effect.orElseSucceed(() => true));

  if (!present) return true;

  if (record.process_start_identity === undefined) return false;

  const currentIdentity = yield* processStartIdentity(record.pid);

  return currentIdentity !== undefined && currentIdentity !== record.process_start_identity;
});

/** Resolves and validates one registry record without creating files. */
const readRegistryRecord = Effect.fn('readRegistryRecord')(function* (
  projectRoot: string,
  runId: string,
) {
  const path = yield* prepareEvalProjectFile(
    projectRoot,
    join(EVAL_REGISTRY_DIRECTORY, `${runId}.json`),
    {
      errorCode: 'run_failed',
      message: 'The eval cancellation registry is unsafe.',
    },
  );

  const record = yield* registryIO(() => readFile(path, 'utf8')).pipe(
    Effect.flatMap((contents) =>
      Effect.try(() => parseRegistryRecord(JSON.parse(contents), runId)),
    ),
    Effect.orElseSucceed(() => undefined),
  );

  return record === undefined ? undefined : { path, record };
});

/** Finds only registrations whose local process is known to have exited. */
const interruptedEvalRegistrations = Effect.fn('interruptedEvalRegistrations')(function* (
  projectRoot: string,
  runId?: string,
) {
  let runIds: string[];

  if (runId !== undefined) runIds = [runId];
  else {
    const directory = yield* resolveContainedPath(projectRoot, EVAL_REGISTRY_DIRECTORY, {
      expect: 'directory',
      problem: () =>
        new LocalError('run_failed', 'The eval cancellation registry is unsafe.', {
          path: EVAL_REGISTRY_DIRECTORY,
        }),
    });

    const entries = yield* registryIO(() => readdir(directory)).pipe(
      Effect.catchIf(
        (error) => errnoCode(error.cause) === 'ENOENT',
        () => Effect.succeed([]),
      ),
    );

    runIds = entries.flatMap((entry) => {
      if (!entry.endsWith('.json')) return [];

      const parsed = parseWithSchema(
        evalCancelRequestSchema.fields.run_id,
        basename(entry, '.json'),
      );

      return parsed.ok ? [parsed.value] : [];
    });
  }

  const dead = [];

  for (const id of runIds) {
    const registration = yield* readRegistryRecord(projectRoot, id);

    if (registration !== undefined && (yield* ownerIsGone(registration.record))) {
      dead.push(registration);
    }
  }

  return dead;
});

/** Publishes one authenticated run-scoped request without signalling unrelated process work. */
const signalRegisteredEvalRun = Effect.fn('signalRegisteredEvalRun')(function* (
  projectRoot: string,
  runId: string,
) {
  const localControllers = yield* CancellationRegistry;
  const registration = yield* readRegistryRecord(projectRoot, runId);

  if (registration === undefined) return 'not_active' as const;
  const { path, record } = registration;
  const local = localControllers.get(registryKey(projectRoot, runId));

  if (record.pid === process.pid && local?.token === record.token) {
    local.controller.abort(new Error(`Eval run ${runId} was cancelled.`));

    return 'cancellation_requested' as const;
  }

  if (yield* ownerIsGone(record)) return 'owner_gone' as const;

  const requestPath = join(dirname(path), `${runId}.cancel.json`);
  const temporaryPath = `${requestPath}.${randomUUID()}.tmp`;

  yield* publishRegistryFile(
    temporaryPath,
    requestPath,
    `${JSON.stringify({ run_id: runId, token: record.token } satisfies EvalCancellationRequest)}\n`,
  );

  return 'cancellation_requested' as const;
}, Effect.uninterruptible);

export {
  detachEvalRun,
  interruptedEvalRegistrations,
  registerEvalRun,
  removeEvalRegistryRecord,
  signalRegisteredEvalRun,
  unregisterEvalRun,
};
