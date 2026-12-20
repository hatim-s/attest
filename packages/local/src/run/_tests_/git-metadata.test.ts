import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as Effect from 'effect/Effect';
import { afterEach, describe, expect, it } from 'vitest';

import { valueFromExit } from '../../internal/effect-exit.js';
import { parseGitStatus, readGitMetadata } from '../git-metadata.js';

const COMMIT = '9b431c33a47abbebb1418b9e362ae8e7a76c3211';

/** Porcelain v2 output as `git status --porcelain=v2 --branch` prints it. */
const status = (head: string, entries: string[] = [], oid = COMMIT): string =>
  [
    `# branch.oid ${oid}`,
    `# branch.head ${head}`,
    '# branch.upstream origin/main',
    '# branch.ab +? -?',
    ...entries,
  ].join('\n');

const temporaryDirectories: string[] = [];

/** A fresh directory and a `git` bound to it that ignores the machine's identity and hooks. */
const temporaryRepository = async () => {
  const root = await mkdtemp(join(tmpdir(), 'attest-git-metadata-'));
  temporaryDirectories.push(root);

  const git = (...arguments_: string[]): string =>
    execFileSync(
      'git',
      [
        '-C',
        root,
        '-c',
        'user.name=Attest',
        '-c',
        'user.email=attest@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...arguments_,
      ],
      { encoding: 'utf8', input: '' },
    ).trim();

  return { root, git };
};

const read = (root: string) => Effect.runPromiseExit(readGitMetadata(root)).then(valueFromExit);

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe('parseGitStatus', () => {
  it('reads a clean work tree as not dirty despite its header lines', () => {
    expect(parseGitStatus(status('main'))).toEqual({
      commit: COMMIT,
      branch: 'main',
      dirty: false,
    });
  });

  it.each([
    ['modified', `1 .M N... 100644 100644 100644 ${COMMIT} ${COMMIT} src/a.ts`],
    ['renamed', `2 R. N... 100644 100644 100644 ${COMMIT} ${COMMIT} R100 b.ts\ta.ts`],
    ['unmerged', `u UU N... 100644 100644 100644 100644 ${COMMIT} ${COMMIT} ${COMMIT} a.ts`],
    ['untracked only', '? notes.md'],
  ])('marks a %s path as dirty', (_name, entry) => {
    expect(parseGitStatus(status('main', [entry]))?.dirty).toBe(true);
  });

  it('keeps every segment of a branch name that contains slashes', () => {
    expect(parseGitStatus(status('perf/single-git-metadata'))?.branch).toBe(
      'perf/single-git-metadata',
    );
  });

  it('records a detached HEAD without a branch', () => {
    expect(parseGitStatus(status('(detached)'))).toStrictEqual({ commit: COMMIT, dirty: false });
  });

  it('records nothing before the first commit', () => {
    expect(parseGitStatus(status('main', ['? notes.md'], '(initial)'))).toBeUndefined();
  });
});

describe('readGitMetadata', () => {
  // Only `status` can report a dirty tree, so this fails if a bad flag forces the fallback.
  it('reads the commit, branch and dirty state of a work tree', async () => {
    const { root, git } = await temporaryRepository();
    git('init', '--quiet', '--initial-branch=feat/git-metadata');
    git('commit', '--quiet', '--allow-empty', '-m', 'initial');
    const clean = { commit: git('rev-parse', 'HEAD'), branch: 'feat/git-metadata' };

    await expect(read(root)).resolves.toEqual({ ...clean, dirty: false });
    await writeFile(join(root, 'attest-untracked.txt'), 'new');
    await expect(read(root)).resolves.toEqual({ ...clean, dirty: true });
  });

  it('keeps the commit and branch when status itself fails', async () => {
    // A bare repository has a HEAD commit but no work tree for `git status` to read.
    const { root, git } = await temporaryRepository();
    git('init', '--quiet', '--bare', '--initial-branch=main');
    const commit = git('commit-tree', git('mktree'), '-m', 'initial');
    git('update-ref', 'refs/heads/main', commit);

    await expect(read(root)).resolves.toEqual({ commit, branch: 'main', dirty: false });
  });
});
