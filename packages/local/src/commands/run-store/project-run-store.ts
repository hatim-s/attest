import * as Effect from 'effect/Effect';
import { resolve } from 'node:path';

import type { RunStore } from '@tasdiq/core';

import { LocalError } from '../../errors/index.js';
import { discoverProject } from '../../project/discover-project.js';
import { projectStorePath } from '../../project/project-store-path.js';
import {
  reportRunHistory,
  reportRunStoreHistory,
  type RunHistoryNotice,
} from '../../run/reconcile-interrupted-runs.js';
import { withReadonlyRunStore, withReadonlyRunStoreFile } from './readonly-run-store.js';

/** Where a command reads runs: an explicit store file, or the store of the discovered project. */
type RunStoreLocation = {
  project?: string;
  storePath?: string;
  workingDirectory: string;
};

const missingStore = (storePath: string): LocalError =>
  new LocalError('resource_not_found', `There is no run store at ${storePath}.`, {
    path: '--store',
    hint: 'Pass the path of an existing runs.db file, or drop --store to use the project store.',
  });

/** Finds the store file. Only an explicit path works without a project. */
const locateRunStore = Effect.fn('locateRunStore')(function* ({
  project,
  storePath,
  workingDirectory,
}: RunStoreLocation) {
  if (storePath !== undefined) return resolve(workingDirectory, storePath);
  const { root } = yield* discoverProject({ project, workingDirectory });

  return projectStorePath(root);
});

/**
 * Repairs interrupted runs, then reads the located store without creating it. A project that has no store yet yields undefined,
 * which every caller reports as a missing run; a missing explicit file is its own mistake.
 */
const withProjectRunStore = Effect.fn('withProjectRunStore')(function* <T, E, R>(
  { onRepair, ...location }: RunStoreLocation & { onRepair?: RunHistoryNotice },
  operation: (store: RunStore) => Effect.Effect<T, E, R>,
) {
  if (location.storePath === undefined) {
    const { root } = yield* discoverProject(location);
    yield* reportRunHistory(root, onRepair);

    return yield* withReadonlyRunStore(root, operation);
  }

  const path = yield* locateRunStore(location);
  yield* reportRunStoreHistory(path, onRepair);
  const result = yield* withReadonlyRunStoreFile(path, operation);

  if (result === undefined) return yield* missingStore(location.storePath);

  return result;
});

export { locateRunStore, missingStore, withProjectRunStore, type RunStoreLocation };
