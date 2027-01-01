import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parseWithSchemaSync, stripStruct } from '@tasdiq/contracts';
import { isMetricImportPath } from '@tasdiq/core';
import { anchoredCall } from '../../internal/open-anchored.js';
import { isProjectPath } from '../../project/project-path.js';
import type { BunMetafile } from './bun-build.js';
import { MetricBuildError } from './metric-build-error.js';

/** The only project folder whose files a metric can import and push can upload. */
const CODE_FOLDER = 'tasdiq/metrics/code/';

const packageManifestSchema = stripStruct({
  name: Schema.optional(Schema.String),
  type: Schema.optional(Schema.String),
});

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

/** Reports whether an import of a package from a file finds it in a `node_modules` folder above. */
const canFindPackage = (file: string, specifier: string): boolean => {
  const name = packageNameOf(specifier);

  if (name === undefined) return false;

  for (let folder = dirname(file); ; folder = dirname(folder)) {
    if (existsSync(join(folder, 'node_modules', name))) return true;

    if (folder === dirname(folder)) return false;
  }
};

/** Reports whether a package is linked from a source folder instead of installed. */
const isLinkedPackage = ({ root }: InstalledPackage): boolean =>
  packageNameInPath(`${root}/`) === undefined;

/** Reports whether a file is the package's own rather than that of a package nested in it. */
const isInPackage = ({ root }: InstalledPackage, target: string): boolean =>
  isProjectPath(root, target) && !relative(root, target).includes('node_modules/');

/**
 * The hidden folders where package and version managers keep installed packages, or an entry of a
 * store, which has the version in its name.
 */
const packageStore =
  /(?:^|\/)\.(?:asdf|bun|cache|deno|npm-global|nvm|pnpm|pnpm-store|store|volta)\/|\/pnpm\/store\/|@\d[^/]*\/node_modules\//u;

/**
 * Reports whether a package's real folder is hidden, going by its path from the project. A project
 * can itself be in a hidden folder, so the absolute path says nothing.
 */
const isHiddenPackage = (projectRoot: string, { root }: InstalledPackage): boolean => {
  const path = relative(projectRoot, root);

  return /(?:^|\/)\.(?!\.?(?:\/|$))/u.test(path) && !packageStore.test(path);
};

/**
 * Reports whether a specifier names a project file where the file really is. Bun adds an extension,
 * finds an `index` file, and reads `.js` as `.ts`. Any other difference means that a link or a
 * `package.json` led to the file, and push uploads neither.
 */
const namesRealPath = (importerKey: string, specifier: string, key: string): boolean => {
  const named = join(dirname(importerKey), specifier);
  const withoutExtension = key.replace(/\.[^./]+$/u, '');

  return (
    named === key ||
    [named, named.replace(/\.m?js$/u, '')].includes(withoutExtension) ||
    named.replace(/\/$/u, '') === withoutExtension.replace(/(?:^|\/)index$/u, '')
  );
};

const refuseHiddenFile = (script: string, path: string): MetricBuildError =>
  new MetricBuildError(script, `It imports the hidden file ${path}.`, {
    hint: 'Hidden files and folders such as .env often hold secrets, so they are never uploaded.',
  });

/** Explains why a file that belongs to no package cannot be part of the build. */
const refuseProjectFile = (script: string, path: string): MetricBuildError => {
  if (packageNameInPath(path) !== undefined)
    return new MetricBuildError(
      script,
      `It imports ${path.slice(path.lastIndexOf('node_modules/'))} from a package outside the project.`,
      { hint: 'Install the package in the project and import it by name.' },
    );

  if (/(?:^|\/)\.(?!\.?\/)/u.test(path)) return refuseHiddenFile(script, path);

  if (path.startsWith(CODE_FOLDER))
    return new MetricBuildError(script, `It imports ${path}, which cannot be uploaded.`, {
      hint: 'Imported files must end in .ts, .js, .mjs, .json or .txt. Their names can hold letters, digits, - and _.',
    });

  return new MetricBuildError(
    script,
    `It imports ${path}, which is outside ${CODE_FOLDER}${path.startsWith('../') ? ' and outside the project' : ''}.`,
    {
      hint: `Move ${basename(path)} to ${CODE_FOLDER} and import it from there. Push uploads only that folder's files, and pull restores them.`,
    },
  );
};

/** Reads the `package.json` that applies to a file, which is the nearest one above it. */
const readNearestManifest = Effect.fn('readNearestManifest')(function* (file: string) {
  for (let folder = dirname(file); ; folder = dirname(folder)) {
    const manifest = join(folder, 'package.json');

    const text = yield* anchoredCall('readFile', manifest, () => readFile(manifest, 'utf8')).pipe(
      Effect.orElseSucceed(() => undefined),
    );

    if (text !== undefined) {
      // BOUNDARY: Only two fields are read from another package's manifest, through its schema.
      return yield* Effect.try(() =>
        parseWithSchemaSync(packageManifestSchema, JSON.parse(text)),
      ).pipe(Effect.orElseSucceed(() => ({ name: undefined, type: undefined })));
    }

    if (folder === dirname(folder)) return { name: undefined, type: undefined };
  }
});

/**
 * Finds packages the way an import does, through the `node_modules` folders above a file. The link
 * decides, not the real path, because package managers keep packages in shared stores and
 * workspaces keep them in source folders. Remembers every package that it finds.
 */
const createPackageFinder = (projectRoot: string) => {
  const found = new Map<string, InstalledPackage>();

  /** Returns the package that an import of `name` from `folder` reaches. */
  const importPackage = Effect.fn('importPackage')(function* (folder: string, name: string) {
    for (let from = folder; ; from = dirname(from)) {
      const link = join(from, 'node_modules', name);

      const root = yield* anchoredCall('realpath', link, () => realpath(link)).pipe(
        Effect.catch((error) =>
          error.code === 'ENOENT' || error.code === 'ENOTDIR'
            ? Effect.succeed(undefined)
            : Effect.fail(error),
        ),
      );

      // Workspaces also link the project itself. Its files are the project's own, not a package's.
      if (root !== undefined && !isProjectPath(root, projectRoot)) {
        const known = found.get(root) ?? { name, root };
        found.set(root, known);

        return known;
      }

      if (from === dirname(from)) return undefined;
    }
  });

  /**
   * Returns the package that owns a file. Bun leaves out a file that only passes on an import, so
   * the importer may be unknown, or may name one package and get a file of another. A file then
   * still has to belong to a package that one of the packages found so far can import.
   */
  const findOwner = Effect.fn('findOwner')(function* (
    key: string,
    importer?: { folder: string; specifier: string },
  ) {
    // A package can link to this folder too, but push uploads what is in it as the project's own.
    if (isMetricImportPath(key) && !key.includes('node_modules/')) return undefined;

    const target = resolve(projectRoot, key);
    const named = importer === undefined ? undefined : packageNameOf(importer.specifier);

    if (importer !== undefined && named !== undefined) yield* importPackage(importer.folder, named);

    const known = [...found.values()].find((candidate) => isInPackage(candidate, target));

    if (known !== undefined) return known;
    const name = packageNameInPath(key) ?? (yield* readNearestManifest(target)).name;

    if (name === undefined) return undefined;

    for (const folder of [importer?.folder ?? projectRoot, projectRoot, ...found.keys()]) {
      const owner = yield* importPackage(folder, name);

      if (owner !== undefined && isInPackage(owner, target)) return owner;
    }

    return undefined;
  });

  return { findOwner, importPackage };
};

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
  const { findOwner, importPackage } = createPackageFinder(root);
  const modules = new Map<string, BundledModule>([[script, { path: script }]]);

  /** Returns the entry for a file, or the reason why it cannot be in the build. */
  const nameModule = (key: string, owner: InstalledPackage | undefined) => {
    if (owner !== undefined) {
      const path = `node_modules/${owner.name}/${relative(owner.root, resolve(root, key))}`;

      if (isHiddenPackage(root, owner)) return refuseHiddenFile(script, `${key} as ${path}`);

      return /\/\./u.test(path) ? refuseHiddenFile(script, path) : { path, package: owner };
    }

    if (!isMetricImportPath(key)) return refuseProjectFile(script, key);

    if (inputs[key] === undefined)
      return new MetricBuildError(script, `Bun skips ${key}, so it would not be uploaded.`, {
        hint: 'The package.json above it sets "sideEffects": false. Import from the file that has the code, or remove that setting.',
      });

    return { path: key };
  };

  /** Refuses a package that only an alias leads to, because its settings are not uploaded. */
  const refuseAlias = Effect.fn('refuseAlias')(function* (importerKey: string, specifier: string) {
    const name = packageNameOf(specifier);

    if (specifier.startsWith('.') || specifier === '') return undefined;

    if (name !== undefined && (yield* importPackage(dirname(resolve(root, importerKey)), name)))
      return undefined;

    return new MetricBuildError(script, `${importerKey} imports the alias ${specifier}.`, {
      hint: 'Import the package by its own name. The settings that define an alias are not uploaded, so the metric would not work after a pull.',
    });
  });

  /** Refuses an import of a project file that would not find the file after a pull. */
  const refuseImport = (importerKey: string, key: string, specifier: string) => {
    if (specifier.startsWith('.') && namesRealPath(importerKey, specifier, key)) return undefined;

    return new MetricBuildError(script, `${importerKey} imports ${key} as ${specifier}.`, {
      hint: 'Import the file by the relative path that it really has. Push does not upload links, or the settings that define an alias, so the metric would not work after a pull.',
    });
  };

  // Maps and sets visit entries added while they are iterated, so this walks the import graph, and
  // then the files that no listed import leads to.
  for (const start of [script, ...Object.keys(inputs)]) {
    if (!modules.has(start)) {
      const module = nameModule(start, yield* findOwner(start));

      if (module instanceof MetricBuildError) return yield* module;
      modules.set(start, module);
    }

    const reached = new Set([start]);

    for (const importerKey of reached) {
      const importer = modules.get(importerKey)!;

      for (const { path: key, original, external } of inputs[importerKey]?.imports ?? []) {
        // `bun:wrap` holds Bun's own helper functions.
        if (external === true || key.startsWith('bun:')) continue;

        if (!modules.has(key)) {
          // The text of a `data:` import is already part of the file that has it.
          const module = key.startsWith('dataurl:')
            ? importer
            : nameModule(
                key,
                yield* findOwner(key, {
                  folder: dirname(resolve(root, importerKey)),
                  specifier: original ?? '',
                }),
              );

          if (module instanceof MetricBuildError) return yield* module;
          modules.set(key, module);
          reached.add(key);
        }

        // The same file can be imported in several ways, and each one must work after a pull.
        if (importer.package !== undefined || original === undefined || key.startsWith('dataurl:'))
          continue;

        const refusal =
          modules.get(key)!.package === undefined
            ? refuseImport(importerKey, key, original)
            : yield* refuseAlias(importerKey, original);

        if (refusal !== undefined) return yield* refusal;
      }
    }
  }

  return modules;
});

export {
  canFindPackage,
  isLinkedPackage,
  packageNameInPath,
  packageNameOf,
  readNearestManifest,
  resolveBundledModules,
  type BundledModule,
};
