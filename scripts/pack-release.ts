import { isString, parseBundleList, parseManifest, parsePackedArchives } from './release-json.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

const releaseDirectory = resolve(root, 'dist/release');

const packageNames = [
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
];

/** The cli bundle step lists its outputs here; see `packages/cli/scripts/bundle-cli.ts`. */
const BUNDLE_LIST = 'cli-bundle.json';

const BUNDLE_OUTPUT = /^cli(?:-[a-z0-9]+)?\.js(?:\.map)?$/u;

/**
 * Selects the bundle files to pack. A turbo cache restore over an older `dist` can leave chunks
 * from another build beside the current ones, so only the chunks the last bundle listed are
 * packed. Packages without a bundle list pack every file.
 */
const bundleFiles = async (source: string) => {
  const distDirectory = join(source, 'dist');
  let listed: Set<string>;

  try {
    listed = parseBundleList(await readFile(join(distDirectory, BUNDLE_LIST), 'utf8'));
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;

    return { listed: new Set<string>(), keep: () => true };
  }

  const keep = (path: string) =>
    dirname(path) !== distDirectory ||
    !BUNDLE_OUTPUT.test(basename(path)) ||
    listed.has(basename(path));

  return { listed, keep };
};

/** Packs only built artifacts, rewriting workspace references to the exact release version. */
const packRelease = async (): Promise<void> => {
  const manifests = await Promise.all(
    packageNames.map(async (name) => {
      const manifest = parseManifest(
        await readFile(resolve(root, 'packages', name, 'package.json'), 'utf8'),
      );

      return { directory: name, manifest };
    }),
  );

  const versions = new Set(manifests.map(({ manifest }) => manifest.version));

  if (versions.size !== 1 || !/^\d+\.\d+\.\d+-alpha\.\d+$/.test(manifests[0]!.manifest.version)) {
    throw new Error('All release packages must use the same x.y.z-alpha.n version.');
  }

  const byName = new Map(manifests.map(({ manifest }) => [manifest.name, manifest]));
  const staging = await mkdtemp(join(tmpdir(), 'attest-pack-'));
  await rm(releaseDirectory, { force: true, recursive: true });
  await mkdir(releaseDirectory, { recursive: true });

  try {
    const checksums: string[] = [];

    for (const { directory, manifest } of manifests) {
      if (manifest.private) throw new Error(`${manifest.name} is private.`);
      const staged = join(staging, directory);
      const source = resolve(root, 'packages', directory);
      await mkdir(staged);
      const bundle = await bundleFiles(source);

      for (const entry of manifest.files.filter((file) => !['LICENSE', 'NOTICE'].includes(file))) {
        await cp(join(source, entry), join(staged, entry), {
          recursive: true,
          filter: (path) =>
            !/(^|\/)_tests_?(\/|$)/.test(path) &&
            !path.endsWith('.tsbuildinfo') &&
            bundle.keep(path),
        });
      }

      await cp(resolve(root, 'LICENSE'), join(staged, 'LICENSE'));
      await cp(resolve(root, 'NOTICE'), join(staged, 'NOTICE'));

      try {
        await cp(join(source, 'README.md'), join(staged, 'README.md'));
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
        await cp(resolve(root, 'README.md'), join(staged, 'README.md'));
      }

      for (const dependencies of [manifest.dependencies, manifest.optionalDependencies]) {
        for (const [name, version] of Object.entries(dependencies ?? {})) {
          if (version.startsWith('workspace:')) {
            const dependency = byName.get(name);

            if (!dependency || dependency.private)
              throw new Error(`Unpublishable dependency ${name}.`);
            dependencies![name] = dependency.version;
          }
        }
      }

      // Consumers receive compiled code and never need the monorepo build toolchain.
      delete manifest.scripts;
      delete manifest.devDependencies;
      await writeFile(join(staged, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

      const packed = parsePackedArchives(
        execFileSync(
          'npm',
          ['pack', '--json', '--ignore-scripts', '--pack-destination', releaseDirectory],
          {
            cwd: staged,
            encoding: 'utf8',
          },
        ),
      );

      const result = packed[0];

      if (
        !result ||
        !['LICENSE', 'NOTICE'].every((file) => result.files.some(({ path }) => path === file))
      ) {
        throw new Error(`Missing license or notice in ${manifest.name}.`);
      }

      if (result.files.some(({ path }) => /(^|\/)(src|_tests_?|node_modules)\//.test(path))) {
        throw new Error(`Unexpected source or dependencies in ${manifest.name}.`);
      }

      for (const file of bundle.listed) {
        if (!result.files.some(({ path }) => path === `dist/${file}`)) {
          throw new Error(`Missing bundle file dist/${file} in ${manifest.name}.`);
        }
      }

      const exportTargets = Object.values(manifest.exports ?? {}).flatMap((entry) =>
        isString(entry) ? [entry] : Object.values(entry),
      );

      for (const target of exportTargets) {
        if (!target.includes('*') && !result.files.some(({ path }) => path === target.slice(2))) {
          throw new Error(`Missing exported artifact ${target} in ${manifest.name}.`);
        }
      }

      const binaryTargets = isString(manifest.bin)
        ? [manifest.bin]
        : Object.values(manifest.bin ?? {});

      for (const target of binaryTargets) {
        if (!result.files.some(({ path }) => path === target.replace(/^\.\//, ''))) {
          throw new Error(`Missing binary artifact ${target} in ${manifest.name}.`);
        }
      }

      const archive = await readFile(join(releaseDirectory, result.filename));
      checksums.push(`${createHash('sha256').update(archive).digest('hex')}  ${result.filename}`);
      console.log(
        `${manifest.name}@${manifest.version}: ${join(releaseDirectory, result.filename)}`,
      );
    }

    await writeFile(join(releaseDirectory, 'SHA256SUMS'), `${checksums.sort().join('\n')}\n`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
};

await packRelease();
