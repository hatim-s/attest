import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parseWithSchemaSync, stripStruct } from '@tasdiq/contracts';
import { isMetricImportPath } from '@tasdiq/core';
import { anchoredCall } from '../../internal/open-anchored.js';
import { isProjectPath } from '../../project/project-path.js';
import type { BunMetafile } from './bun-build.js';
import { MetricBuildError } from './metric-build-error.js';

const packageManifestSchema = stripStruct({ name: Schema.optional(Schema.String) });

/** A package that a metric imports by name. `root` is its real folder, which may be a shared store. */
type InstalledPackage = { name: string; root: string };

/** One file in a build. */
type BundledModule = {
  /** The project path, or `node_modules/<name>/…` wherever the package is really installed. */
  path: string;
  /** Absent for the project's own files. */
  package?: InstalledPackage;
};

/** Returns the package a specifier names, or nothing for a path or a `#` alias. */
const packageNameOf = (specifier: string): string | undefined =>
  /^(?:\.{1,2}(?:\/|$)|[/#])/u.test(specifier)
    ? undefined
    : /^(?:@[^/]+\/)?[^/]+/u.exec(specifier)?.[0];

/** Returns the innermost package folder named in a path, such as `ajv` in `node_modules/ajv/x.js`. */
const packageNameInPath = (path: string): string | undefined =>
  /.*(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//u.exec(path)?.[1];

/** Reports whether a package is linked from a source folder instead of installed. */
const isLinkedPackage = ({ root }: InstalledPackage): boolean =>
  packageNameInPath(`${root}/`) === undefined;

/**
 * Finds the package that holds `target` the way an import from `importer` finds it, through the
 * `node_modules` folders above. The link decides, not the real path, because package managers keep
 * packages in shared stores and workspaces keep them in source folders.
 */
const findPackage = Effect.fn('findPackage')(function* (
  projectRoot: string,
  { importer, name, target }: { importer: string; name: string; target: string },
) {
  let folder = importer;

  while (folder !== dirname(folder)) {
    folder = dirname(folder);

    const link = join(folder, 'node_modules', name);

    const root = yield* anchoredCall('realpath', link, () => realpath(link)).pipe(
      Effect.catch((error) =>
        error.code === 'ENOENT' || error.code === 'ENOTDIR'
          ? Effect.succeed(undefined)
          : Effect.fail(error),
      ),
    );

    // Workspaces also link the project itself. Its files are the project's own, not a package's.
    if (root !== undefined && isProjectPath(root, target) && !isProjectPath(root, projectRoot))
      return { name, root };
  }

  return undefined;
});

const refuseHiddenFile = (script: string, path: string): MetricBuildError =>
  new MetricBuildError(script, `It imports the hidden file ${path}.`, {
    hint: 'Hidden files such as .env often hold secrets, so they are never uploaded.',
  });

/** Explains why a file that belongs to no package cannot be part of the build. */
const refuseProjectFile = (script: string, path: string): MetricBuildError => {
  if (/(?:^|\/)\.(?!\.?\/)/u.test(path)) return refuseHiddenFile(script, path);

  if (path.startsWith('tasdiq/metrics/code/'))
    return new MetricBuildError(script, `It imports ${path}, which cannot be uploaded.`, {
      hint: 'Imported files must end in .ts, .js, .mjs, .json or .txt. Their names can hold letters, digits, - and _.',
    });

  return new MetricBuildError(
    script,
    `It imports ${path}, which is outside tasdiq/metrics/code/${path.startsWith('../') ? ' and outside the project' : ''}.`,
    {
      hint: `Move ${basename(path)} to tasdiq/metrics/code/ and import it from there. Push uploads only that folder's files, and pull restores them.`,
    },
  );
};

/** Reports whether a file is the package's own rather than that of a package nested in it. */
const isInPackage = ({ root }: InstalledPackage, target: string): boolean =>
  isProjectPath(root, target) && !relative(root, target).includes('node_modules/');

/** Reads the name of the package around a file, for a package in a source folder. */
const readPackageName = Effect.fn('readPackageName')(function* (file: string) {
  for (let folder = dirname(file); folder !== dirname(folder); folder = dirname(folder)) {
    const manifest = join(folder, 'package.json');

    const text = yield* anchoredCall('readFile', manifest, () => readFile(manifest, 'utf8')).pipe(
      Effect.orElseSucceed(() => undefined),
    );

    if (text === undefined) continue;

    // BOUNDARY: Only the name is read from another package's manifest, through its schema.
    return yield* Effect.try(
      () => parseWithSchemaSync(packageManifestSchema, JSON.parse(text)).name,
    ).pipe(Effect.orElseSucceed(() => undefined));
  }

  return undefined;
});

/**
 * Names every file in a build, following imports from the metric script. Each file must be the
 * project's own metric code or belong to a package imported by name. Anything else fails, because
 * the build would upload a file that nobody chose to upload.
 */
const resolveBundledModules = Effect.fn('resolveBundledModules')(function* (
  root: string,
  script: string,
  inputs: BunMetafile['inputs'],
) {
  const modules = new Map<string, BundledModule>();
  const packages = new Map<string, InstalledPackage>();
  const queue: string[] = [];

  /** Adds a file that belongs to `owner`, or to the project when it has none. */
  const add = (key: string, owner: InstalledPackage | undefined): MetricBuildError | undefined => {
    if (owner === undefined && !isMetricImportPath(key)) return refuseProjectFile(script, key);

    // Bun leaves out project files that only pass on imports when they have no side effects.
    // Without them the uploaded project would miss a file.
    if (owner === undefined && inputs[key] === undefined)
      return new MetricBuildError(script, `Bun skips ${key}, so it would not be uploaded.`, {
        hint: 'The package.json above it sets "sideEffects": false. Import from the file that has the code, or remove that setting.',
      });

    const path =
      owner === undefined
        ? key
        : `node_modules/${owner.name}/${relative(owner.root, resolve(root, key))}`;

    if (basename(path).startsWith('.')) return refuseHiddenFile(script, path);

    if (owner !== undefined) packages.set(owner.root, owner);
    modules.set(key, { path, package: owner });
    queue.push(key);

    return undefined;
  };

  /** Follows the imports of every file in the queue. */
  const followImports = Effect.fn('followImports')(function* () {
    for (let importerKey = queue.shift(); importerKey !== undefined; importerKey = queue.shift()) {
      const importer = modules.get(importerKey)!;

      for (const { path: key, original = '', external } of inputs[importerKey]?.imports ?? []) {
        // `bun:wrap` holds Bun's own helper functions.
        if (external === true || key.startsWith('bun:') || modules.has(key)) continue;

        // The text of a `data:` import is already part of the file that has it.
        if (key.startsWith('dataurl:')) {
          modules.set(key, importer);
          continue;
        }

        const target = resolve(root, key);

        let owner =
          importer.package !== undefined && isInPackage(importer.package, target)
            ? importer.package
            : undefined;

        for (const name of [packageNameOf(original), packageNameInPath(key)]) {
          if (owner !== undefined || name === undefined) continue;
          owner = yield* findPackage(root, { importer: resolve(root, importerKey), name, target });
        }

        const refusal = add(key, owner);

        if (refusal !== undefined) return yield* refusal;
      }
    }
  });

  modules.set(script, { path: script });
  queue.push(script);
  yield* followImports();

  // Bun also leaves out package files that only pass on imports, and with them the way to the files
  // behind them. Those must still belong to a package that the files found so far can import.
  for (const key of Object.keys(inputs)) {
    if (modules.has(key)) continue;
    const target = resolve(root, key);
    let owner = [...packages.values()].find((candidate) => isInPackage(candidate, target));
    const name = packageNameInPath(key) ?? (yield* readPackageName(target));

    for (const folder of [root, ...packages.keys()]) {
      if (owner !== undefined || name === undefined) break;
      owner = yield* findPackage(root, { importer: join(folder, 'package.json'), name, target });
    }

    const refusal = add(key, owner);

    if (refusal !== undefined) return yield* refusal;
    yield* followImports();
  }

  return modules;
});

export { isLinkedPackage, packageNameInPath, resolveBundledModules, type BundledModule };
