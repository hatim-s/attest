import { execFileSync } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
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
  const root = await mkdtemp(join(tmpdir(), 'tasdiq-git-metadata-'));
  temporaryDirectories.push(root);

  const git = (...arguments_: string[]): string =>
    execFileSync(
      'git',
      [
        '-C',
        root,
        '-c',
        'user.name=Tasdiq',
        '-c',
        'user.email=tasdiq@example.com',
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

/** A program that records that it ran, kept outside the work tree so it never makes it dirty. */
const markerProgram = async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tasdiq-git-program-'));
  temporaryDirectories.push(directory);
  const marker = join(directory, 'ran');
  const program = join(directory, 'program');
  await writeFile(program, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });

  return { marker, program };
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
    await writeFile(join(root, 'tasdiq-untracked.txt'), 'new');
    await expect(read(root)).resolves.toEqual({ ...clean, dirty: true });
  });

  it('keeps the commit and branch when status itself fails', async () => {
    const { root, git } = await temporaryRepository();
    git('init', '--quiet', '--initial-branch=main');
    git('commit', '--quiet', '--allow-empty', '-m', 'initial');
    const commit = git('rev-parse', 'HEAD');
    await writeFile(join(root, '.git', 'index'), 'not an index');

    await expect(read(root)).resolves.toEqual({ commit, branch: 'main', dirty: false });
  });

  it('does not run a command from a repository that a clone carries as plain files', async () => {
    const { root, git } = await temporaryRepository();
    const { marker, program } = await markerProgram();
    git('init', '--quiet', '--bare', '--initial-branch=main');
    git('update-ref', 'refs/heads/main', git('commit-tree', git('mktree'), '-m', 'initial'));
    git('config', 'core.bare', 'false');
    git('config', 'core.worktree', '.');
    git('config', 'core.fsmonitor', program);

    await expect(read(root)).resolves.toBeUndefined();
    await expect(access(marker)).rejects.toThrow('ENOENT');
  });

  it('does not run a file monitor, a hook or a fetch that the project configures', async () => {
    const { root, git } = await temporaryRepository();
    const { marker, program } = await markerProgram();
    await writeFile(join(root, 'a.txt'), 'a');
    git('init', '--quiet', '--initial-branch=main');
    git('add', 'a.txt');
    git('commit', '--quiet', '-m', 'initial');
    const tree = git('rev-parse', 'HEAD^{tree}');
    const hooks = join(root, '.git', 'hooks');
    await mkdir(hooks, { recursive: true });
    await copyFile(program, join(hooks, 'post-index-change'));
    // A changed timestamp makes `status` refresh the index, which is what triggers the hook.
    await utimes(join(root, 'a.txt'), new Date(0), new Date(0));

    for (const [name, value] of [
      ['core.fsmonitor', program],
      ['core.repositoryformatversion', '1'],
      ['extensions.partialClone', 'origin'],
      ['remote.origin.promisor', 'true'],
      ['remote.origin.url', 'ssh://host.invalid/repository'],
      ['core.sshCommand', program],
    ] as const)
      git('config', name, value);
    await rm(join(root, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));

    await read(root);
    await expect(access(marker)).rejects.toThrow('ENOENT');
  });
});
