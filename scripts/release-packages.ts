import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

const releaseDirectory = fileURLToPath(new URL('../dist/release', import.meta.url));

/** Names the file in the release directory that records which commit the archives came from. */
const commitFile = 'COMMIT';

/** Release directories in dependency order, with each package after its dependencies. */
const releasePackageNames = [
  'contracts',
  'core',
  'api',
  'executor',
  'client',
  'runtime',
  'web',
  'local',
  'cli',
  'schemas',
] as const;

/** Selects the npm tag for a supported release version. */
const distTagFor = (version: string): 'alpha' | 'latest' => {
  if (/^\d+\.\d+\.\d+-alpha\.\d+$/.test(version)) return 'alpha';

  if (/^\d+\.\d+\.\d+$/.test(version)) return 'latest';
  throw new Error(`Invalid release version ${version}; expected x.y.z or x.y.z-alpha.n.`);
};

/** Returns the checked-out commit, marked `-dirty` when the worktree has other content. */
const sourceCommit = (): string => {
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

  return `${git('rev-parse', 'HEAD')}${git('status', '--porcelain') ? '-dirty' : ''}`;
};

export { commitFile, distTagFor, releaseDirectory, releasePackageNames, sourceCommit };
