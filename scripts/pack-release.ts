import {
  commitFile,
  distTagFor,
  releaseDirectory,
  releasePackageNames,
  sourceCommit,
} from './release-packages.js';
import { isString, parseManifest, parsePackedArchives } from './release-json.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

const cliDocs = [
  'index.md',
  'quickstart.md',
  'TELEMETRY.md',
  'cli',
  'concepts',
  'integrations',
  'reference',
  'specs',
];

/** Copies the installed documentation map and the pages it points to. */
const stageCliDocs = async (staged: string): Promise<void> => {
  await mkdir(join(staged, 'docs'));
  await cp(join(root, 'llms.txt'), join(staged, 'llms.txt'));

  for (const entry of cliDocs) {
    await cp(join(root, 'docs', entry), join(staged, 'docs', entry), { recursive: true });
  }
};

/** Rejects TypeScript output left behind after a source file was deleted. */
const assertCurrentBuild = async (source: string): Promise<void> => {
  const emitted = await readdir(join(source, 'dist'), { recursive: true });
  const authored = new Set(await readdir(join(source, 'src'), { recursive: true }));

  for (const file of emitted) {
    const extension = /(?:\.d\.ts|\.js)$/;

    if (extension.test(file) && !authored.has(file.replace(extension, '.ts'))) {
      throw new Error(
        `Stale build output: ${join(source, 'dist', file)}. Clean dist and build info before rebuilding.`,
      );
    }
  }
};

/** Packs only built artifacts, rewriting workspace references to the exact release version. */
const packRelease = async (): Promise<void> => {
  const manifests = await Promise.all(
    releasePackageNames.map(async (name) => {
      const manifest = parseManifest(
        await readFile(resolve(root, 'packages', name, 'package.json'), 'utf8'),
      );

      return { directory: name, manifest };
    }),
  );

  const versions = new Set(manifests.map(({ manifest }) => manifest.version));

  if (versions.size !== 1) throw new Error('All release packages must use the same version.');
  distTagFor(manifests[0]!.manifest.version);

  const byName = new Map(manifests.map(({ manifest }) => [manifest.name, manifest]));
  const staging = await mkdtemp(join(tmpdir(), 'tasdiq-pack-'));
  await rm(releaseDirectory, { force: true, recursive: true });
  await mkdir(releaseDirectory, { recursive: true });

  try {
    const checksums: string[] = [];

    for (const { directory, manifest } of manifests) {
      if (manifest.private) throw new Error(`${manifest.name} is private.`);
      const staged = join(staging, directory);
      const source = resolve(root, 'packages', directory);
      await mkdir(staged);

      if (directory !== 'web' && directory !== 'schemas') await assertCurrentBuild(source);

      for (const entry of manifest.files.filter((file) => !['LICENSE', 'NOTICE'].includes(file))) {
        await cp(join(source, entry), join(staged, entry), {
          recursive: true,
          filter: (path) => !/(^|\/)_tests_?(\/|$)/.test(path) && !path.endsWith('.tsbuildinfo'),
        });
      }

      await cp(resolve(root, 'LICENSE'), join(staged, 'LICENSE'));
      await cp(resolve(root, 'NOTICE'), join(staged, 'NOTICE'));

      try {
        await cp(join(source, 'README.md'), join(staged, 'README.md'));
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
        throw new Error(`Missing README.md for ${manifest.name}.`, { cause: error });
      }

      if (directory === 'cli') {
        await stageCliDocs(staged);
        manifest.files.push('docs', 'llms.txt');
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
    // Two builds of one version have the same file names, so publishing needs their origin.
    await writeFile(join(releaseDirectory, commitFile), `${sourceCommit()}\n`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
};

await packRelease();
