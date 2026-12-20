import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSourceMap, readPackageManifest, type PackageManifest } from './package-manifest.js';
import { collectBundledPackages, renderNotices } from './third-party-notices.js';

const packageDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const repositoryRoot = resolve(packageDirectory, '../..');

const distDirectory = join(packageDirectory, 'dist');

const NOTICES_FILE = 'THIRD_PARTY_NOTICES.md';

/** Lists every file the bundle wrote, so packing can leave out chunks from older builds. */
const BUNDLE_LIST_FILE = 'cli-bundle.json';

/** Bundle outputs in `dist`: the entry, its chunks and their maps. */
const BUNDLE_OUTPUT = /^cli(?:-[a-z0-9]+)?\.js(?:\.map)?$/u;

/**
 * Packages the bundle leaves to Node's resolver. `@libsql/client` loads a native binding from an
 * optional platform package. `@vercel/sandbox` loads only for Vercel Sandbox agents and has a large
 * dependency tree. Both are dependencies of the published package. `just-bash` reads WebAssembly
 * files by path, so it could not be inlined; the bin does not reach it today, and it is listed so
 * that if it ever does, it stays external and the dependency check fails until `@attest/cli`
 * declares it. `bun:sqlite` and `node:` built-ins stay external without being listed.
 */
const EXTERNAL_PACKAGES = ['@libsql/client', '@vercel/sandbox', 'just-bash'];

/**
 * Maps every workspace export to its TypeScript source, so the bundle and its source maps come
 * from `src` rather than from each package's compiled `dist`. Exports without a source file, such
 * as the generated dashboard module, keep their built target.
 */
const workspaceSourceExports = async (): Promise<{
  sources: Map<string, string>;
  manifests: PackageManifest[];
}> => {
  const packagesDirectory = join(repositoryRoot, 'packages');
  const sources = new Map<string, string>();
  const manifests: PackageManifest[] = [];

  for (const directory of await readdir(packagesDirectory)) {
    const root = join(packagesDirectory, directory);

    if (!existsSync(join(root, 'package.json'))) continue;
    const manifest = await readPackageManifest(root);
    manifests.push(manifest);

    for (const [subpath, built] of Object.entries(manifest.exports)) {
      const source = built.replace(/^\.\/dist\//u, './src/').replace(/\.js$/u, '.ts');

      if (source !== built && existsSync(join(root, source))) {
        sources.set(`${manifest.name}${subpath.slice(1)}`, join(root, source));
      }
    }
  }

  return { sources, manifests };
};

/**
 * Gives a bundled file a path that does not depend on the build machine. Bun installs packages
 * in a global cache outside the repository, so third-party files are named as if they lived in
 * the repository's `node_modules`.
 */
const canonicalPath = (file: string): string => {
  const marker = '/node_modules/';
  const index = file.lastIndexOf(marker);

  return index === -1
    ? file
    : join(repositoryRoot, 'node_modules', file.slice(index + marker.length));
};

/**
 * Rewrites machine paths in the emitted files. Bun prefixes each inlined module with a `// path`
 * comment and records absolute-looking source paths in each map. Maps also drop `sourcesContent`:
 * stack traces need only the mappings, and the sources are in the public repository.
 */
const normalizeOutputs = async (outputs: readonly string[], inputs: readonly string[]) => {
  const commentPaths = new Map(
    inputs.map((input) => [
      input,
      relative(repositoryRoot, canonicalPath(resolve(packageDirectory, input))),
    ]),
  );

  for (const output of outputs) {
    const text = await readFile(output, 'utf8');

    if (output.endsWith('.map')) {
      const map = parseSourceMap(text);

      const sources = map.sources.map((source) =>
        relative(dirname(output), canonicalPath(resolve(dirname(output), source))),
      );

      await writeFile(output, JSON.stringify({ ...map, sources, sourcesContent: undefined }));
      continue;
    }

    // Line-preserving: only the text after `// ` changes, so map line numbers stay valid.
    const rewritten = text.replaceAll(/^\/\/ (.+)$/gmu, (line, path: string) => {
      const canonical = commentPaths.get(path);

      return canonical === undefined ? line : `// ${canonical}`;
    });

    await writeFile(output, rewritten);
  }

  for (const output of outputs) {
    const text = await readFile(output, 'utf8');

    for (const leak of [repositoryRoot, homedir(), '.bun/install/cache']) {
      if (text.includes(leak)) throw new Error(`${output} still contains the path ${leak}.`);
    }
  }
};

/**
 * Renames each chunk by a hash of its normalized content. Bun derives `[hash]` from input paths,
 * which differ between machines, so the same sources gave different chunk names and tarballs.
 * References to other chunks are blanked before hashing, so import cycles between chunks do not
 * matter, and Bun's debug ids are replaced by the same content hash. Returns the renamed outputs.
 */
const renameChunksByContent = async (outputs: readonly string[]): Promise<string[]> => {
  const scripts = outputs.filter((file) => file.endsWith('.js'));

  const chunkNames = scripts.flatMap((file) =>
    basename(file) === 'cli.js' ? [] : [basename(file, '.js')],
  );

  if (chunkNames.length === 0) return [...outputs];

  // Old names are 8 characters and new ones 12, so a rename never overwrites an unread chunk.
  const reference = new RegExp(chunkNames.join('|'), 'gu');
  const debugIdComment = /^\/\/# debugId=[0-9A-F]+$/mu;
  const debugIdField = /"debugId":"[0-9A-F]+"/u;

  const hashed = await Promise.all(
    scripts.map(async (file) => {
      const code = await readFile(file, 'utf8');
      const map = await readFile(`${file}.map`, 'utf8');

      const blanked = `${code.replace(debugIdComment, '')}\n${map.replace(debugIdField, '')}`;

      const digest = createHash('sha256')
        .update(blanked.replaceAll(reference, 'cli-chunk'))
        .digest('hex');

      return { file, code, map, digest };
    }),
  );

  const renamed = new Map(
    hashed.flatMap(({ file, digest }) =>
      basename(file) === 'cli.js' ? [] : [[basename(file, '.js'), `cli-${digest.slice(0, 12)}`]],
    ),
  );

  if (new Set(renamed.values()).size !== renamed.size) {
    throw new Error('Two CLI chunks have the same content hash.');
  }

  const targets = new Map<string, string>();

  for (const { file, code, map, digest } of hashed) {
    const id = digest.slice(0, 32).toUpperCase();
    const target = join(dirname(file), `${renamed.get(basename(file, '.js')) ?? 'cli'}.js`);

    await writeFile(
      target,
      code
        .replace(debugIdComment, `//# debugId=${id}`)
        .replaceAll(reference, (name) => renamed.get(name) ?? name),
    );
    await writeFile(`${target}.map`, map.replace(debugIdField, `"debugId":"${id}"`));

    if (target !== file) {
      await rm(file);
      await rm(`${file}.map`);
    }

    targets.set(file, target);
    targets.set(`${file}.map`, `${target}.map`);
  }

  return outputs.map((file) => targets.get(file) ?? file);
};

/**
 * Lists the bare specifiers the bundle leaves to Node and checks that the published manifest
 * declares each with the same range as the workspace package that uses it.
 */
const checkExternalDependencies = async (
  outputs: readonly string[],
  manifests: readonly PackageManifest[],
) => {
  const manifest = await readPackageManifest(packageDirectory);
  const declared = { ...manifest.dependencies, ...manifest.optionalDependencies };
  const specifiers = new Set<string>();

  for (const output of outputs.filter((file) => file.endsWith('.js'))) {
    const text = await readFile(output, 'utf8');

    for (const match of text.matchAll(
      // `from "pkg"`, `import "pkg"` with no binding, `import("pkg")`, and Bun's CJS `__require`.
      /(?:\bfrom\s*|\bimport\s*\(?\s*|__require\()"((?:@[\w.-]+\/)?\w[\w.:-]*(?:\/[\w.-]+)*)"/gu,
    )) {
      specifiers.add(match[1]!);
    }
  }

  // Built-ins stay external by design; every other specifier is reduced to its package name.
  const packages = [...specifiers].flatMap((specifier) =>
    specifier.startsWith('node:') ||
    specifier.startsWith('bun:') ||
    builtinModules.includes(specifier)
      ? []
      : [
          specifier
            .split('/')
            .slice(0, specifier.startsWith('@') ? 2 : 1)
            .join('/'),
        ],
  );

  for (const name of new Set(packages)) {
    const range = declared[name];

    if (range === undefined) {
      throw new Error(`The bundle imports ${name} at run time; declare it in @attest/cli.`);
    }

    for (const owner of manifests) {
      const ownerRange = owner.dependencies[name] ?? owner.optionalDependencies[name];

      if (ownerRange !== undefined && ownerRange !== range) {
        throw new Error(`@attest/cli declares ${name}@${range}; ${owner.name} uses ${ownerRange}.`);
      }
    }
  }

  return [...new Set(packages)].sort();
};

/**
 * Bundles the `attest` bin into `dist/cli.js` with code-split `dist/cli-*.js` chunks, replacing the
 * compiled entry. The library entry `dist/index.js` and its declarations stay as `tsc` emitted
 * them. Chunks sit beside the entry so `../package.json`, which the CLI reads for its version,
 * resolves from every output file.
 */
const bundleCli = async (): Promise<void> => {
  for (const file of await readdir(distDirectory)) {
    if (BUNDLE_OUTPUT.test(file) || file === NOTICES_FILE || file === BUNDLE_LIST_FILE) {
      await rm(join(distDirectory, file));
    }
  }

  const { sources, manifests } = await workspaceSourceExports();

  const result = await Bun.build({
    entrypoints: [join(packageDirectory, 'src/cli.ts')],
    outdir: distDirectory,
    root: join(packageDirectory, 'src'),
    target: 'node',
    format: 'esm',
    splitting: true,
    // `linked` writes the `sourceMappingURL` comment that `node --enable-source-maps` follows.
    sourcemap: 'linked',
    metafile: true,
    naming: { entry: '[name].[ext]', chunk: 'cli-[hash].[ext]' },
    external: EXTERNAL_PACKAGES.flatMap((name) => [name, `${name}/*`]),
    plugins: [
      {
        name: 'workspace-source',
        setup: (build) =>
          build.onResolve({ filter: /^@attest\// }, ({ path }) => {
            const source = sources.get(path);

            return source === undefined ? undefined : { path: source };
          }),
      },
    ],
  });

  if (!result.success) throw new Error(`CLI bundle failed:\n${result.logs.join('\n')}`);

  const inputs = Object.keys(result.metafile.inputs);

  await normalizeOutputs(
    result.outputs.map(({ path }) => path),
    inputs,
  );

  const outputs = await renameChunksByContent(result.outputs.map(({ path }) => path));
  const externals = await checkExternalDependencies(outputs, manifests);

  const bundled = await collectBundledPackages(
    inputs.map((input) => resolve(packageDirectory, input)),
  );

  await writeFile(join(distDirectory, NOTICES_FILE), renderNotices(bundled));

  const files = [...outputs.map((file) => basename(file)), NOTICES_FILE].sort();
  await writeFile(join(distDirectory, BUNDLE_LIST_FILE), `${JSON.stringify({ files }, null, 2)}\n`);

  const chunks = outputs.filter((file) => file.endsWith('.js')).length;

  console.log(
    `Bundled the attest bin into ${chunks} files with ${bundled.length} third-party packages; external: ${externals.join(', ')}.`,
  );
};

await bundleCli();
