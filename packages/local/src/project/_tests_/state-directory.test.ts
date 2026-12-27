import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as Effect from 'effect/Effect';
import { afterEach, describe, expect, it } from 'vitest';

import { LocalError } from '../../errors/index.js';
import { valueFromExit } from '../../internal/effect-exit.js';
import { resolveContainedPath } from '../project-path.js';
import {
  createStoreDirectory,
  ensureStateDirectory,
  ensureStateDirectoryFor,
} from '../state-directory.js';

const roots: string[] = [];

const createRoot = async (): Promise<string> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tasdiq-state-directory-')));
  roots.push(root);

  return root;
};

const walk = (root: string, path: string) =>
  Effect.runPromiseExit(
    resolveContainedPath(root, path, {
      createDirectories: true,
      expect: 'file',
      problem: (problem) => new LocalError('output_write_failed', problem),
    }),
  ).then(valueFromExit);

const prepare = (root: string) =>
  Effect.runPromiseExit(ensureStateDirectory(root)).then(valueFromExit);

const prepareFor = (root: string, path: string) =>
  Effect.runPromiseExit(ensureStateDirectoryFor(root, path)).then(valueFromExit);

const createStore = (directory: string) =>
  Effect.runPromiseExit(createStoreDirectory(directory)).then(valueFromExit);

const ignoreFile = (root: string) => readFile(join(root, '.tasdiq', '.gitignore'), 'utf8');

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('the .tasdiq folder', () => {
  it('is ignored by git when a command prepares it, and by itself when it holds a store', async () => {
    const prepared = await createRoot();
    await prepare(prepared);
    await expect(ignoreFile(prepared)).resolves.toBe('*\n');

    const store = await createRoot();
    await createStore(join(store, '.tasdiq'));
    await expect(ignoreFile(store)).resolves.toBe('*\n');
  });

  it('gets the rule when an older version created it, and keeps a rule the user wrote', async () => {
    const root = await createRoot();
    await mkdir(join(root, '.tasdiq'));
    await prepare(root);
    await expect(ignoreFile(root)).resolves.toBe('*\n');

    await writeFile(join(root, '.tasdiq', '.gitignore'), 'runs.db\n');
    await prepare(root);
    await expect(ignoreFile(root)).resolves.toBe('runs.db\n');
  });

  it('writes nothing through a link, or for a path outside the folder', async () => {
    const outside = await createRoot();
    const root = await createRoot();
    await prepareFor(root, 'reports/run.html');
    await expect(lstat(join(root, '.tasdiq'))).rejects.toThrow('ENOENT');

    await symlink(outside, join(root, '.tasdiq'));
    await prepareFor(root, '.tasdiq/run.html');
    await expect(readdir(outside)).resolves.toEqual([]);
  });

  it('gets nothing from a path walk, and other folders get no rule', async () => {
    const root = await createRoot();
    await walk(root, '.tasdiq/eval-runs/run.json');
    await walk(root, 'artifacts/result.xml');
    await createStore(join(root, 'stores'));

    for (const folder of ['.tasdiq', 'artifacts', 'stores'])
      await expect(readFile(join(root, folder, '.gitignore'))).rejects.toThrow('ENOENT');
  });
});
