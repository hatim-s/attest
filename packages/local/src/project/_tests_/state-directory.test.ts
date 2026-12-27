import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as Effect from 'effect/Effect';
import { afterEach, describe, expect, it } from 'vitest';

import { LocalError } from '../../errors/index.js';
import { valueFromExit } from '../../internal/effect-exit.js';
import { resolveContainedPath } from '../project-path.js';
import { createStoreDirectory } from '../state-directory.js';

const roots: string[] = [];

const createRoot = async (): Promise<string> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'attest-state-directory-')));
  roots.push(root);

  return root;
};

const walk = (root: string, path: string, createDirectories: boolean) =>
  Effect.runPromiseExit(
    resolveContainedPath(root, path, {
      createDirectories,
      expect: 'file',
      problem: (problem) => new LocalError('output_write_failed', problem),
    }),
  ).then(valueFromExit);

const createStore = (directory: string) =>
  Effect.runPromiseExit(createStoreDirectory(directory)).then(valueFromExit);

const ignoreFile = (root: string) => readFile(join(root, '.attest', '.gitignore'), 'utf8');

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('the .attest folder', () => {
  it('is ignored by git when either path helper creates it', async () => {
    const walked = await createRoot();
    await walk(walked, '.attest/eval-runs/run.json', true);
    await expect(ignoreFile(walked)).resolves.toBe('*\n');

    const store = await createRoot();
    await createStore(join(store, '.attest'));
    await expect(ignoreFile(store)).resolves.toBe('*\n');
  });

  it('gets the rule when an older version created it, and keeps a rule the user wrote', async () => {
    const root = await createRoot();
    await mkdir(join(root, '.attest'));
    await walk(root, '.attest/runs.db', true);
    await expect(ignoreFile(root)).resolves.toBe('*\n');

    await writeFile(join(root, '.attest', '.gitignore'), 'runs.db\n');
    await walk(root, '.attest/runs.db', true);
    await expect(ignoreFile(root)).resolves.toBe('runs.db\n');
  });

  it('gets nothing from a path check that creates nothing, and other folders get no rule', async () => {
    const root = await createRoot();
    await walk(root, '.attest/runs.db', false);
    await expect(ignoreFile(root)).rejects.toThrow('ENOENT');

    await walk(root, 'artifacts/result.xml', true);
    await createStore(join(root, 'stores'));

    for (const folder of ['artifacts', 'stores'])
      await expect(readFile(join(root, folder, '.gitignore'))).rejects.toThrow('ENOENT');
  });
});
