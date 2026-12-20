import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as Effect from 'effect/Effect';
import { describe, expect, it } from 'vitest';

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
  it('keeps the commit and branch when status itself fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'attest-git-metadata-'));

    // A bare repository has a HEAD commit but no work tree for `git status` to read.
    const git = (...arguments_: string[]): string =>
      execFileSync('git', ['-C', root, ...arguments_], { encoding: 'utf8', input: '' }).trim();

    try {
      git('init', '--quiet', '--bare', '--initial-branch=main');
      const tree = git('mktree');

      const commit = git(
        '-c',
        'user.name=Attest',
        '-c',
        'user.email=attest@example.com',
        'commit-tree',
        tree,
        '-m',
        'initial',
      );

      git('update-ref', 'refs/heads/main', commit);

      await expect(
        Effect.runPromiseExit(readGitMetadata(root)).then(valueFromExit),
      ).resolves.toEqual({ commit, branch: 'main', dirty: false });
    } finally {
      await rm(root, { recursive: true });
    }
  });
});
