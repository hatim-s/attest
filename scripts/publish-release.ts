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
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));

type Archive = { name: string; path: string; integrity: string };

/** Validates the complete archive set and its recorded checksums before publication. */
const readArchives = async (): Promise<{ version: string; archives: Archive[] }> => {
  const { version } = parseManifest(
    await readFile(join(root, 'packages/cli/package.json'), 'utf8'),
  );

  distTagFor(version);
  const files = (await readdir(releaseDirectory)).filter((file) => file.endsWith('.tgz'));
  const expected = releasePackageNames.map((name) => `tasdiq-${name}-${version}.tgz`);

  if (files.length !== expected.length || expected.some((file) => !files.includes(file))) {
    throw new Error('Release directory must contain exactly the ten expected archives.');
  }

  const lines = (await readFile(join(releaseDirectory, 'SHA256SUMS'), 'utf8')).trim().split('\n');
  const checksums = new Map<string, string>();

  for (const line of lines) {
    const match = /^([a-f0-9]{64})  ([^/]+\.tgz)$/.exec(line);

    if (!match || checksums.has(match[2]!)) throw new Error(`Invalid checksum line: ${line}`);
    checksums.set(match[2]!, match[1]!);
  }

  if (checksums.size !== expected.length || expected.some((file) => !checksums.has(file))) {
    throw new Error('SHA256SUMS must list exactly the ten expected archives.');
  }

  const archives: Archive[] = [];

  for (const [index, file] of expected.entries()) {
    const path = join(releaseDirectory, file);
    const contents = await readFile(path);

    if (createHash('sha256').update(contents).digest('hex') !== checksums.get(file)) {
      throw new Error(`Checksum mismatch for ${file}.`);
    }

    const manifest = parseManifest(
      execFileSync('tar', ['-xOzf', path, 'package/package.json'], { encoding: 'utf8' }),
    );

    const name = `@tasdiq/${releasePackageNames[index]}`;

    if (manifest.name !== name || manifest.version !== version) {
      throw new Error(
        `Expected ${name}@${version} in ${file}, found ${manifest.name}@${manifest.version}.`,
      );
    }

    archives.push({
      name,
      path,
      integrity: `sha512-${createHash('sha512').update(contents).digest('base64')}`,
    });
  }

  return { version, archives };
};

/** Reads a published integrity, treating only npm's explicit E404 as absence. */
const registryIntegrity = (
  directory: string,
  name: string,
  version: string,
): string | undefined => {
  const result = spawnSync(
    'npm',
    ['view', `${name}@${version}`, 'dist.integrity', '--json', '--prefer-online'],
    { cwd: directory, encoding: 'utf8' },
  );

  if (result.error) throw result.error;

  if (result.status !== 0) {
    try {
      const response = parseJson(result.stdout);

      if (
        isRecord(response) &&
        response.error !== undefined &&
        isRecord(response.error) &&
        response.error.code === 'E404'
      )
        return undefined;
    } catch {
      // A non-JSON error is not evidence that the package is missing.
    }

    throw new Error(`npm view ${name}@${version} failed: ${result.stderr || result.stdout}`);
  }

  const integrity = parseJson(result.stdout);

  if (!isString(integrity) || !integrity)
    throw new Error(`Missing integrity for ${name}@${version}.`);

  return integrity;
};

/** Checks all release inputs, then publishes or resumes in dependency order. */
const publishRelease = async (): Promise<void> => {
  const { values } = parseArgs({
    options: { user: { type: 'string' }, confirm: { type: 'boolean' } },
    strict: true,
  });

  if (!values.user) throw new Error('--user is required.');

  const commit = sourceCommit();

  if (commit.endsWith('-dirty')) {
    throw new Error('Git worktree must be clean before publishing.');
  }

  const packedCommit = (await readFile(join(releaseDirectory, commitFile), 'utf8')).trim();

  if (packedCommit !== commit) {
    throw new Error(
      `The archives were built from ${packedCommit}, but the checkout is at ${commit}. Run bun run release:check to rebuild them.`,
    );
  }

  const { version, archives } = await readArchives();
  const tag = distTagFor(version);
  const directory = await mkdtemp(join(tmpdir(), 'tasdiq-publish-'));

  try {
    const user = execFileSync('npm', ['whoami'], { cwd: directory, encoding: 'utf8' }).trim();

    if (user !== values.user) {
      throw new Error(
        `npm account is ${user}, expected ${values.user}. For a second login without replacing the first, run npm login --userconfig <file> and then set NPM_CONFIG_USERCONFIG=<file>.`,
      );
    }

    for (const [index, archive] of archives.entries()) {
      const existing = registryIntegrity(directory, archive.name, version);

      if (existing !== undefined) {
        if (existing !== archive.integrity)
          throw new Error(`Integrity mismatch for ${archive.name}@${version}.`);
        console.log(`${archive.name}@${version} is already published.`);
        continue;
      }

      if (!values.confirm) {
        console.log(`Would publish ${archive.name}@${version} with tag ${tag}.`);
        continue;
      }

      console.log(`Publishing ${archive.name}@${version} with tag ${tag}.`);

      const result = spawnSync(
        'npm',
        ['publish', archive.path, '--access', 'public', '--tag', tag],
        { cwd: directory, stdio: 'inherit' },
      );

      if (result.error || result.status !== 0) {
        const scopeHint =
          index === 0
            ? ' The tasdiq organisation must exist on npm and be owned by that user.'
            : '';

        throw new Error(`npm publish failed for ${archive.name}.${scopeHint}`, {
          cause: result.error,
        });
      }

      const deadline = Date.now() + 300_000;
      let published = false;

      while (Date.now() < deadline) {
        const visible = registryIntegrity(directory, archive.name, version);

        if (visible !== undefined) {
          if (visible !== archive.integrity)
            throw new Error(`Integrity mismatch for ${archive.name}@${version}.`);
          published = true;
          break;
        }

        await new Promise((resolve) => setTimeout(resolve, 3000));
      }

      if (!published)
        throw new Error(
          `Timed out waiting for ${archive.name}@${version}. Rerunning the command continues from there.`,
        );
    }

    console.log('Next: bun run release:verify');
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
};

await publishRelease();
