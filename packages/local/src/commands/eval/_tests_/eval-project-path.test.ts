import * as Effect from 'effect/Effect';
import { withStoreScope } from '../../../store/index.js';
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { openTestStore as openStore, run as executeB2 } from '../../../store/_tests_/b1-fixture.js';

import { openEvalProjectStore as acquireEvalStore } from '../eval-project-path.js';

/** Runs each fixture inside the native store lifetime. */
const withEvalStore = <A>(
  root: string,
  use: (store: Effect.Success<ReturnType<typeof acquireEvalStore>>) => Promise<A>,
) =>
  executeB2(
    withStoreScope((owner) =>
      Effect.gen(function* () {
        const store = yield* acquireEvalStore(root, owner);

        return yield* Effect.promise(() => use(store));
      }),
    ),
  );

const directories: string[] = [];

/** Creates and tracks one isolated directory for the store-boundary regression fixtures. */
const createTemporaryDirectory = async (prefix: string): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);

  return directory;
};

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe('openEvalProjectStore', () => {
  it('preserves final SQLite file symlink rejection', async () => {
    const projectRoot = await createTemporaryDirectory('attest-store-boundary-');
    const outside = await createTemporaryDirectory('attest-store-outside-');
    await mkdir(join(projectRoot, '.attest'));
    await symlink(join(outside, 'runs.db'), join(projectRoot, '.attest', 'runs.db'));

    await expect(withEvalStore(projectRoot, async () => {})).rejects.toMatchObject({
      code: 'run_failed',
      path: '.attest/runs.db',
    });
    expect(await readdir(outside)).toEqual([]);
  });

  it('keeps the canonical directory in place while SQLite is open', async () => {
    const projectRoot = await createTemporaryDirectory('attest-store-boundary-');

    const runId = await withEvalStore(projectRoot, async (store) => {
      expect(await readdir(projectRoot)).toEqual(['.attest']);

      const run = await executeB2(
        store.runs.createRun({
          configHash: 'sha256:boundary',
          configJson: '{}',
          schemaId: 'legacy',
        }),
      );

      await executeB2(store.runs.finalizeRun(run.id, 'completed'));
      await expect(executeB2(store.runs.getRun(run.id))).resolves.toMatchObject({
        status: 'completed',
      });

      return run.id;
    });

    expect((await lstat(join(projectRoot, '.attest'))).isSymbolicLink()).toBe(false);
    expect((await lstat(join(projectRoot, '.attest', 'runs.db'))).isFile()).toBe(true);
    expect((await readdir(projectRoot)).filter((entry) => entry.endsWith('.opening'))).toEqual([]);

    const reopened = await openStore(join(projectRoot, '.attest', 'runs.db'));

    try {
      await expect(executeB2(reopened.runs.getRun(runId))).resolves.toMatchObject({
        status: 'completed',
      });
    } finally {
      await reopened.close();
    }
  });
  it('names the damaged store and a repair in the run error', async () => {
    const root = await realpath(await createTemporaryDirectory('attest-damaged-store-'));
    const path = join(root, '.attest', 'runs.db');
    await mkdir(join(root, '.attest'));
    await writeFile(path, 'This file is not a SQLite database.');

    await expect(withEvalStore(root, async () => {})).rejects.toMatchObject({
      code: 'run_failed',
      path,
      message: `The run store at ${path} is damaged, so restore it from a backup or move it aside.`,
    });
  });

  it('leaves a stranded store in place and tells the user how to restore it', async () => {
    const root = await createTemporaryDirectory('attest-stranded-store-');
    const stranded = '.attest-a5af8135-0886-46d0-a503-e97bf89738c8.opening';
    await mkdir(join(root, stranded));
    await writeFile(join(root, stranded, 'runs.db'), 'old store');

    await expect(withEvalStore(root, async () => {})).rejects.toMatchObject({
      code: 'run_failed',
      path: stranded,
      message: `A previous Attest run left its store in ${stranded}. Rename ${stranded} to .attest to restore it, then rerun the command.`,
    });
    expect(await readdir(root)).toEqual([stranded]);
  });
});
