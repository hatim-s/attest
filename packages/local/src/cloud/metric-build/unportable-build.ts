import { basename, join, resolve } from 'node:path';
import type { BunBuild } from './bun-build.js';
import { canFindPackage, packageNameOf, type BundledModule } from './bundled-modules.js';
import { MetricBuildError } from './metric-build-error.js';
import { findFolderPath, readModuleCode, withPortablePaths } from './portable-output.js';
import {
  cloudBuiltins,
  findUnsupportedInModule,
  findUnsupportedInScript,
} from './unsupported-code.js';

const ONE_FILE_HINT =
  'The cloud runs a metric as one JavaScript file. Use a package that is written in JavaScript only.';

const BUILTINS_HINT = `A cloud metric can import these built-in modules: ${[...cloudBuiltins].join(', ')}.`;

/** The project, and every folder of this machine whose name must not reach an upload. */
type LocalPaths = { root: string; folders: readonly string[] };

/** Starts a sentence about a file: a package by its name, and the project's own file by its path. */
const nameUser = (module: BundledModule | undefined): string =>
  module?.package === undefined ? (module?.path ?? 'The build') : `Package ${module.package.name}`;

/** Refuses a file that Bun could only copy next to the JavaScript, such as a native addon. */
const refuseAsset = (
  script: string,
  { assets: [asset] }: BunBuild,
  modules: ReadonlyMap<string, BundledModule>,
): MetricBuildError | undefined => {
  if (asset === undefined) return undefined;

  // Bun names a copied file `<name>-<hash>.<extension>`.
  const original = asset.replace(/-[a-z\d]{8}(?=\.[^.]*$)/u, '');
  const module = [...modules.values()].find(({ path }) => basename(path) === original);
  const user = module?.package === undefined ? 'It' : nameUser(module);
  const path = module?.path ?? asset;

  return new MetricBuildError(
    script,
    asset.endsWith('.node')
      ? `${user} needs the native addon ${path}.`
      : `${user} needs ${path}, which cannot be part of a JavaScript file.`,
    { hint: ONE_FILE_HINT },
  );
};

/** Refuses code that still loads a module the cloud does not have, or that names a local folder. */
const refuseLocalCode = (
  script: string,
  { code, inputs, bytesInOutput }: BunBuild,
  modules: ReadonlyMap<string, BundledModule>,
  { root, folders }: LocalPaths,
): MetricBuildError | undefined => {
  const parts = readModuleCode(code, new Set(modules.keys()));
  const reasons: string[] = [];

  for (const [key, { imports }] of Object.entries(inputs)) {
    if ((bytesInOutput.get(key) ?? 0) === 0) continue;

    // The whole build stands in for a file whose comment is missing.
    for (const reason of findUnsupportedInModule({
      imports,
      text: parts.get(key) ?? code,
      // A package can also import itself by name.
      canFind: (specifier) =>
        packageNameOf(specifier) === modules.get(key)?.package?.name ||
        canFindPackage(resolve(root, key), specifier),
    }))
      reasons.push(`${nameUser(modules.get(key))} ${reason}.`);
  }

  if (reasons.length > 0)
    return new MetricBuildError(script, reasons[0]!, {
      details: { diagnostics: reasons.map((message) => ({ message })) },
      hint: BUILTINS_HINT,
    });

  const packageFolders = [...modules.values()].flatMap((module) => module.package?.root ?? []);

  const folder = findFolderPath(
    withPortablePaths(code, modules),
    new Set([...folders, ...packageFolders]),
  );

  if (folder === undefined) return undefined;
  const [key] = [...parts].find(([, part]) => findFolderPath(part, [folder]) !== undefined) ?? [];

  return new MetricBuildError(
    script,
    `${nameUser(key === undefined ? undefined : modules.get(key))} puts the path ${folder} into the build.`,
    {
      hint: 'A folder of this machine does not exist in the cloud. Use code that has no absolute path.',
    },
  );
};

/** Packages whose only purpose is to load a compiled addon at run time, which Bun cannot see. */
const addonLoaders = new Set([
  '@mapbox/node-pre-gyp',
  'bindings',
  'node-gyp-build',
  'node-gyp-build-optional-packages',
]);

/** Refuses a package that loads a compiled addon through one of the usual loader packages. */
const refuseAddonLoader = (
  script: string,
  { inputs }: BunBuild,
  modules: ReadonlyMap<string, BundledModule>,
): MetricBuildError | undefined => {
  for (const [importer, { imports }] of Object.entries(inputs)) {
    const user = modules.get(importer)?.package?.name;

    for (const { path } of imports) {
      const imported = modules.get(path)?.package?.name;

      if (imported !== undefined && imported !== user && addonLoaders.has(imported))
        return new MetricBuildError(script, `Package ${user ?? imported} loads a native addon.`, {
          hint: ONE_FILE_HINT,
        });
    }
  }

  return undefined;
};

/** Returns the first reason why a build cannot run in the cloud as one file. */
const refuseUnportableBuild = (
  script: string,
  build: BunBuild,
  modules: ReadonlyMap<string, BundledModule>,
  paths: LocalPaths,
): MetricBuildError | undefined =>
  refuseAsset(script, build, modules) ??
  refuseAddonLoader(script, build, modules) ??
  refuseLocalCode(script, build, modules, paths);

/** Returns the first reason why a script that needs no build cannot run in the cloud. */
const refuseUnportableScript = (
  root: string,
  script: string,
  source: string,
): MetricBuildError | undefined => {
  const reasons = findUnsupportedInScript(source, (specifier) =>
    canFindPackage(join(root, script), specifier),
  ).map((reason) => `It ${reason}.`);

  if (reasons.length === 0) return undefined;

  return new MetricBuildError(script, reasons[0]!, {
    details: { diagnostics: reasons.map((message) => ({ message })) },
    hint: `${BUILTINS_HINT} Use \`import type\` for a type.`,
  });
};

export { refuseUnportableBuild, refuseUnportableScript };
