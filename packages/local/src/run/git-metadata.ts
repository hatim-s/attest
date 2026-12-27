import * as Effect from 'effect/Effect';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { EvalRun } from '@tasdiq/contracts';

const execFileAsync = promisify(execFile);

type GitMetadata = NonNullable<EvalRun['git']>;

/** Builds the recorded value, or nothing when `commit` is missing or is not a commit id. */
const gitMetadata = (
  commit: string | undefined,
  branch: string | undefined,
  dirty: boolean,
): GitMetadata | undefined => {
  if (commit === undefined || !/^[a-f0-9]{7,64}$/u.test(commit)) return undefined;

  return branch === undefined ? { commit, dirty } : { commit, dirty, branch };
};

/** Parses `git status --porcelain=v2 --branch` output. */
const parseGitStatus = (output: string): GitMetadata | undefined => {
  let commit: string | undefined;
  let branch: string | undefined;
  let dirty = false;

  for (const line of output.split('\n')) {
    if (line.startsWith('# branch.oid ')) {
      // A repository with no commits reports `(initial)`, which fails the commit id check.
      commit = line.slice('# branch.oid '.length);
    } else if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length);

      if (head !== '(detached)') branch = head;
    } else if (line !== '' && !line.startsWith('# ')) {
      // Every line that is not a header is a changed, unmerged or untracked path.
      dirty = true;
    }
  }

  return gitMetadata(commit, branch, dirty);
};

/**
 * Settings that keep a project's own git configuration from starting a program. Tasdiq reads git
 * for a project the user may not trust yet, and git runs what the repository configures.
 *
 * - `core.fsmonitor` names a command that `status` runs.
 * - A hook in `core.hooksPath` runs when `status` refreshes the index.
 * - A cloned folder that looks like a bare repository brings its own `config`, unlike a clone.
 *
 * `filter.<name>.clean` can still run. It has no general off switch, and git reads it only from a
 * `.git/config`, which a clone does not carry.
 */
const SAFE_GIT_OPTIONS = [
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'safe.bareRepository=explicit',
] as const;

/** Runs one bounded git command in the project, yielding nothing when it fails for any reason. */
const runGit = (projectRoot: string, arguments_: readonly string[]) =>
  Effect.tryPromise((signal) =>
    execFileAsync('git', ['-C', projectRoot, ...SAFE_GIT_OPTIONS, ...arguments_], {
      encoding: 'utf8',
      // A partial clone would otherwise fetch a missing object through its configured transport.
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
      // Status lists every changed path. Overflowing the 1 MiB default would hide a dirty tree.
      maxBuffer: 64 * 1024 * 1024,
      signal,
      timeout: 2_000,
    }),
  ).pipe(
    Effect.map(({ stdout }) => stdout.trim()),
    Effect.orElseSucceed(() => undefined),
  );

/** Captures bounded Git metadata when the project is in a repository, otherwise omitting it. */
const readGitMetadata = Effect.fn('readGitMetadata')(function* (projectRoot: string) {
  const status = yield* runGit(projectRoot, [
    'status',
    '--porcelain=v2',
    '--branch',
    // Counting commits against the upstream walks history, and nothing records the count.
    '--no-ahead-behind',
    '--untracked-files=normal',
  ]);

  if (status !== undefined) return parseGitStatus(status);

  // Status can fail where HEAD is still readable, such as a timeout on a large work tree or a
  // damaged index. Those runs still record the commit and branch, as not dirty.
  const commit = yield* runGit(projectRoot, ['rev-parse', '--verify', 'HEAD']);

  if (commit === undefined) return undefined;

  const branch = yield* runGit(projectRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);

  return gitMetadata(commit, branch, false);
});

export { parseGitStatus, readGitMetadata };
