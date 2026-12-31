import { NPM_REGISTRY, registryFlags, resolveDestination } from './publish-destination.js';
import { isRecord, isString, parseJson, parseManifest } from './release-json.js';
import {
  commitFile,
  distTagFor,
  releaseDirectory,
  releasePackageNames,
  sourceCommit,
} from './release-packages.js';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** Where the npm commands run, and the one registry that all of them use. */
type Target = { directory: string; registry: string };

type Archive = { name: string; version: string; path: string; integrity: string };

const root = fileURLToPath(new URL('../', import.meta.url));

/** npm can take minutes to serve a version that it has accepted. */
const VISIBLE_LIMIT_MS = 300_000;

const VISIBLE_POLL_MS = 3_000;

const REBUILD_HINT = 'Run bun run release:check to rebuild the archives.';

const LOGIN_HINT =
  'To add a login without replacing the current one, run npm login --userconfig <file> and then export NPM_CONFIG_USERCONFIG=<file>.';

/** Refuses archives that were not built from the clean commit that is checked out. */
const assertPackedFromCheckout = async (): Promise<void> => {
  const commit = sourceCommit();

  if (commit.endsWith('-dirty')) {
    throw new Error('Git worktree must be clean before publishing. Commit or remove the changes.');
  }

  let packedCommit: string;

  try {
    packedCommit = (await readFile(join(releaseDirectory, commitFile), 'utf8')).trim();
  } catch (error) {
    throw new Error(`No packed release in ${releaseDirectory}. ${REBUILD_HINT}`, { cause: error });
  }

  if (packedCommit !== commit) {
    throw new Error(
      `The archives were built from ${packedCommit}, but the checkout is at ${commit}. If some packages are already on npm, check out ${packedCommit} to continue. Otherwise: ${REBUILD_HINT}`,
    );
  }
};

/** Reads SHA256SUMS as a map from archive file name to checksum. */
const readChecksums = async (): Promise<Map<string, string>> => {
  const lines = (await readFile(join(releaseDirectory, 'SHA256SUMS'), 'utf8')).trim().split('\n');

  return new Map(
    lines.map((line) => {
      const [checksum = '', file = ''] = line.split('  ');

      return [file, checksum];
    }),
  );
};

/** Returns the ten archives in publish order after checking their set, checksums and manifests. */
const readArchives = async (version: string): Promise<Archive[]> => {
  const expected = releasePackageNames.map((name) => ({
    name: `@tasdiq/${name}`,
    file: `tasdiq-${name}-${version}.tgz`,
  }));

  const checksums = await readChecksums();
  const wanted = expected.map(({ file }) => file).sort();
  const packed = (await readdir(releaseDirectory)).filter((file) => file.endsWith('.tgz')).sort();

  for (const [source, found] of [
    ['dist/release', packed],
    ['SHA256SUMS', [...checksums.keys()].sort()],
  ] as const) {
    if (found.join() !== wanted.join()) {
      throw new Error(
        `Expected ${wanted.join(', ')} in ${source}, found ${found.join(', ')}. ${REBUILD_HINT}`,
      );
    }
  }

  return Promise.all(
    expected.map(async ({ name, file }) => {
      const path = join(releaseDirectory, file);
      const contents = await readFile(path);

      if (createHash('sha256').update(contents).digest('hex') !== checksums.get(file)) {
        throw new Error(`${file} does not match SHA256SUMS. ${REBUILD_HINT}`);
      }

      const manifest = parseManifest(
        execFileSync('tar', ['-xOzf', path, 'package/package.json'], { encoding: 'utf8' }),
      );

      if (manifest.name !== name || manifest.version !== version) {
        throw new Error(
          `Expected ${name}@${version} in ${file}, found ${manifest.name}@${manifest.version}. ${REBUILD_HINT}`,
        );
      }

      return {
        name,
        version,
        path,
        integrity: `sha512-${createHash('sha512').update(contents).digest('base64')}`,
      };
    }),
  );
};

/** Refuses to continue unless the registry knows this login as the account the caller named. */
const assertAccount = ({ directory, registry }: Target, user: string): void => {
  const result = spawnSync('npm', ['whoami', ...registryFlags(registry)], {
    cwd: directory,
    encoding: 'utf8',
  });

  if (result.error) throw result.error;

  if (result.status !== 0) {
    throw new Error(`npm whoami failed on ${registry}: ${result.stderr.trim()}\n${LOGIN_HINT}`);
  }

  const account = result.stdout.trim();

  if (account !== user) {
    throw new Error(`npm is logged in to ${registry} as ${account}, not ${user}. ${LOGIN_HINT}`);
  }
};

/** Recognizes npm's JSON answer for a package or version that does not exist. */
const isNotFound = (output: string): boolean => {
  try {
    const response = parseJson(output);

    if (!isRecord(response) || response.error === undefined) return false;

    return isRecord(response.error) && response.error.code === 'E404';
  } catch {
    // Output that is not JSON says nothing about the package, so it must not count as missing.
    return false;
  }
};

/** Reports whether npm has this exact archive, and fails if it has other contents or no answer. */
const isPublished = (
  { directory, registry }: Target,
  { name, version, integrity }: Archive,
): boolean => {
  const result = spawnSync(
    'npm',
    [
      'view',
      `${name}@${version}`,
      'dist.integrity',
      '--json',
      '--prefer-online',
      ...registryFlags(registry),
    ],
    { cwd: directory, encoding: 'utf8' },
  );

  if (result.error) throw result.error;

  if (result.status !== 0) {
    if (isNotFound(result.stdout)) return false;
    throw new Error(`npm view ${name}@${version} failed: ${result.stderr || result.stdout}`);
  }

  // npm 12 wraps the value in an array. Older versions print it alone.
  const output = parseJson(result.stdout);
  const published = Array.isArray(output) ? output[0] : output;

  if (published === undefined || !isString(published) || !published) {
    throw new Error(`npm returned no integrity for ${name}@${version}.`);
  }

  if (published !== integrity) {
    throw new Error(
      `npm already has ${name}@${version} with other contents, and a version cannot be replaced. Publish the original archives, or release a new version of all packages.`,
    );
  }

  return true;
};

/** Publishes one archive and waits until npm serves it, because later packages depend on it. */
const publishArchive = async (target: Target, archive: Archive, tag: string): Promise<void> => {
  const { name, version, path } = archive;
  console.log(`Publishing ${name}@${version} with tag ${tag} to ${target.registry}.`);

  // Without --tag, npm uses latest but refuses to move it back to an older version.
  const tagArguments = tag === 'latest' ? [] : ['--tag', tag];

  // npm may ask for two-factor confirmation, so it needs this terminal.
  const result = spawnSync(
    'npm',
    ['publish', path, '--access', 'public', ...tagArguments, ...registryFlags(target.registry)],
    { cwd: target.directory, stdio: 'inherit' },
  );

  if (result.error || result.status !== 0) {
    throw new Error(
      `npm publish failed for ${name}. If npm says that the scope was not found, create the organisation tasdiq on npmjs.com with this account. Run the command again to continue from here.`,
      { cause: result.error },
    );
  }

  const deadline = Date.now() + VISIBLE_LIMIT_MS;

  while (!isPublished(target, archive)) {
    if (Date.now() > deadline) {
      throw new Error(
        `npm accepted ${name}@${version} but does not serve it yet. Run the command again to continue from here.`,
      );
    }

    await sleep(VISIBLE_POLL_MS);
  }
};

/** Checks every release input, then publishes the archives that npm does not have yet. */
const publishRelease = async (): Promise<void> => {
  const { values } = parseArgs({
    options: {
      user: { type: 'string' },
      confirm: { type: 'boolean' },
      registry: { type: 'string' },
    },
    strict: true,
  });

  if (!values.user) throw new Error('Pass --user <npm user>, the account that owns the packages.');

  await assertPackedFromCheckout();

  const { version } = parseManifest(
    await readFile(join(root, 'packages/cli/package.json'), 'utf8'),
  );

  const tag = distTagFor(version);
  const archives = await readArchives(version);

  // The root manifest requires Bun, so npm refuses to run inside the repository.
  const directory = await mkdtemp(join(tmpdir(), 'tasdiq-publish-'));
  let registry = NPM_REGISTRY;

  try {
    registry = resolveDestination(directory, values.registry);
    const target = { directory, registry };
    assertAccount(target, values.user);
    console.log(`Destination: ${target.registry}`);

    for (const archive of archives) {
      if (isPublished(target, archive)) {
        console.log(`${archive.name}@${version} is already published.`);
      } else if (values.confirm) {
        await publishArchive(target, archive, tag);
      } else {
        console.log(`Would publish ${archive.name}@${version} with tag ${tag}.`);
      }
    }
  } finally {
    await rm(directory, { force: true, recursive: true });
  }

  if (!values.confirm) console.log('Dry run: nothing was published. Add --confirm to publish.');
  else if (registry === NPM_REGISTRY)
    console.log('All packages are on npm. Next: bun run release:verify');
  else console.log(`Rehearsal: all packages are on ${registry}, and nothing went to npm.`);
};

await publishRelease();
