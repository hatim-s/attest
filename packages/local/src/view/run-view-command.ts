import {
  reportRunHistory,
  reportRunStoreHistory,
  type RunHistoryNotice,
} from '../run/reconcile-interrupted-runs.js';
import { tryPromiseClassify } from '@tasdiq/contracts';
import * as Effect from 'effect/Effect';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';

import { createSingleProjectCatalog, type RunControl, type ProjectCatalog } from '@tasdiq/core';
import { dashboardHtml } from '@tasdiq/web/embedded';

import {
  locateRunStore,
  missingStore,
  type RunStoreLocation,
} from '../commands/run-store/project-run-store.js';
import { projectStorePath } from '../project/project-store-path.js';
import { describeStoreProject } from '../project/describe-store-project.js';
import { createRegistryCatalog, readRegistry } from '../registry/index.js';
import { createRunLauncher, type CliCommand } from '../run-control/index.js';
import { openStore, type StoreScope } from '../store/index.js';
import { withStoreScope } from '../store/index.js';
import { createStoreDirectory } from '../project/state-directory.js';
import { finishOperation } from '../internal/operation-cleanup.js';
import { CancellationRegistry } from '../commands/eval/eval-cancellation-registry.js';
import { classifyForeignFailure } from '../errors/index.js';
import { startViewServer, type ViewServerHandle } from '../view-server/index.js';

/** What the dashboard serves: one project's store, or every project in the registry. */
type ViewScope =
  | ({ kind: 'store' } & Omit<RunStoreLocation, 'workingDirectory'>)
  | { kind: 'registry'; registryPath: string };

type RunViewCommandOptions = {
  onRepair?: RunHistoryNotice;
  allowPortFallback?: boolean;
  onReady?: (server: ViewServerHandle) => void | Promise<void>;
  port?: number;
  scope: ViewScope;
  signal?: AbortSignal;
  workingDirectory: string;
};

/** The served catalog, and the run control for it when dashboard runs land in what it serves. */
type ViewCatalog = { catalog: ProjectCatalog; control: RunControl | undefined };

/** Reports whether a path is a file; one that cannot be inspected is not. */
const isFile = (path: string) =>
  Effect.tryPromise({ try: () => stat(path), catch: () => false as const }).pipe(
    Effect.map((entry) => entry.isFile()),
    Effect.catch(() => Effect.succeed(false)),
  );

/**
 * Opens the catalog for one view scope. A project without a store gets one, because the dashboard
 * can start its first run; an explicit store must exist. A registry scope creates nothing and opens stores on first read; it
 * reads the registry once here so an unreadable file fails in the terminal before the server
 * starts, not later as a generic API error in the browser.
 */
const openViewCatalog = Effect.fn('openViewCatalog')(function* (
  scope: ViewScope,
  workingDirectory: string,
  command: CliCommand,
  owner: StoreScope,
  onRepair?: RunHistoryNotice,
) {
  if (scope.kind === 'registry') {
    const registry = yield* readRegistry(scope.registryPath);
    yield* Effect.forEach(registry.projects, ({ root }) => reportRunHistory(root, onRepair), {
      discard: true,
    });
    const catalog = createRegistryCatalog({ registryPath: scope.registryPath }, owner);

    return { catalog, control: yield* createRunLauncher({ catalog, command }) };
  }

  const storePath = yield* locateRunStore({ ...scope, workingDirectory });

  if (scope.storePath !== undefined && !(yield* isFile(storePath)))
    return yield* missingStore(scope.storePath);

  yield* reportRunStoreHistory(storePath, onRepair);
  const project = yield* describeStoreProject(storePath);
  yield* createStoreDirectory(dirname(storePath));
  const store = yield* openStore(storePath, owner);
  const catalog = createSingleProjectCatalog(project, store.runs);

  const ownStore = project.root !== undefined && storePath === projectStorePath(project.root);

  return {
    catalog,
    control: ownStore ? yield* createRunLauncher({ catalog, command }) : undefined,
  } satisfies ViewCatalog;
});

/**
 * The CLI serving the dashboard, so runs it starts use the same version and runtime. `argv[1]`
 * is the script the runtime executes; through the `tasdiq` bin link it is that link, which
 * `stat` follows. The runtime's own flags, such as `--import`, come first so the child loads what
 * the server loaded. A program that embeds `runCli` is `argv[1]` itself, so that program is what
 * runs. Only when `argv[1]` is not a file (a compiled binary) is `tasdiq` taken from PATH.
 */
const resolveCliCommand = Effect.fn('resolveCliCommand')(function* () {
  const script = process.argv[1];

  return script !== undefined && (yield* isFile(script))
    ? { command: process.execPath, args: [...process.execArgv, script] }
    : { command: 'tasdiq', args: [] };
});

/** Starts the loopback dashboard and owns abort-driven shutdown. */
const runViewCommand = Effect.fn('runViewCommand')(function* (options: RunViewCommandOptions) {
  const command = yield* resolveCliCommand();

  return yield* withStoreScope((owner) =>
    Effect.scoped(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const { catalog, control } = yield* openViewCatalog(
            options.scope,
            options.workingDirectory,
            command,
            owner,
            options.onRepair,
          );

          const listen = (port?: number) =>
            startViewServer({
              indexHtml: dashboardHtml,
              port,
              catalog,
              control,
              close: () => Effect.void,
            });

          const server = yield* listen(options.port).pipe(
            Effect.catchIf(
              (error) =>
                options.allowPortFallback === true &&
                options.port !== 0 &&
                error.code === 'EADDRINUSE',
              () => listen(0),
            ),
          );

          const primary = yield* Effect.exit(
            restore(
              Effect.gen(function* () {
                if (options.onReady !== undefined)
                  yield* Effect.raceFirst(
                    // An embedder's coded error (local or cli) keeps its code; any other stays unknown.
                    tryPromiseClassify(
                      async () => options.onReady?.(server),
                      classifyForeignFailure,
                    ),
                    options.signal === undefined
                      ? Effect.never
                      : Effect.callback<void>((resume) => {
                          const abort = () => resume(Effect.void);
                          options.signal?.addEventListener('abort', abort, { once: true });

                          if (options.signal?.aborted) abort();

                          return Effect.sync(() =>
                            options.signal?.removeEventListener('abort', abort),
                          );
                        }).pipe(Effect.andThen(server.close()), Effect.andThen(Effect.never)),
                  );

                if (options.signal?.aborted) return;

                if (options.signal === undefined) return yield* server.closed;
                yield* Effect.raceFirst(
                  server.closed,
                  Effect.callback<void>((resume) => {
                    const abort = () => resume(Effect.void);
                    options.signal?.addEventListener('abort', abort, { once: true });

                    if (options.signal?.aborted) abort();

                    return Effect.sync(() => options.signal?.removeEventListener('abort', abort));
                  }),
                );
              }),
            ),
          );

          const release = yield* Effect.exit(server.close());
          yield* finishOperation(primary, [release]);

          return server;
        }),
      ),
    ),
  ).pipe(Effect.provideService(CancellationRegistry, new Map()));
});

export { runViewCommand, type RunViewCommandOptions, type ViewScope };
