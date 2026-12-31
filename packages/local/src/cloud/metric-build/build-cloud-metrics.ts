import * as Effect from 'effect/Effect';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { PORTABLE_MAX_FILE_BYTES } from '@tasdiq/contracts';
import { anchoredCall } from '../../internal/open-anchored.js';
import { findBun, runBunBuild, type BunBuild } from './bun-build.js';
import { isLinkedPackage, resolveBundledModules, type BundledModule } from './bundled-modules.js';
import { MetricBuildError } from './metric-build-error.js';
import { findFolderPath, withPortablePaths } from './portable-output.js';
import { cloudBuiltins, findUnsupportedImports } from './unsupported-imports.js';

type MetricBuild = {
  /** The metric's script, which the build replaces when the metric runs in the cloud. */
  script: string;
  code: string;
  bytes: number;
  /** The project's own files in the build, which are uploaded too so that pull can restore them. */
  projectFiles: string[];
  /** Files of packages that are linked from a source folder, so nobody published them. */
  linkedFiles: string[];
  /** Packages that add code to the build. */
  packages: string[];
  /** What takes up the build, largest first. */
  parts: { name: string; bytes: number }[];
};

/** Formats a size for a message, such as `24 KiB` or `1.9 MiB`. */
const formatBytes = (bytes: number): string =>
  bytes < 1024 ** 2
    ? `${Math.ceil(bytes / 1024)} KiB`
    : `${Number((bytes / 1024 ** 2).toFixed(1))} MiB`;

/** Describes the size of a build and its largest parts. */
const describeSize = ({ bytes, parts }: MetricBuild): string =>
  `${formatBytes(bytes)}, most of it from ${parts
    .slice(0, 3)
    .map((part) => `${part.name} (${formatBytes(part.bytes)})`)
    .join(', ')}`;

/** Lists the files and packages in a build, so the user can check them before an upload. */
const describeContents = ({ bytes, projectFiles, linkedFiles, packages }: MetricBuild): string => {
  const files = `${formatBytes(bytes)} from ${[...projectFiles, ...linkedFiles].join(', ')}`;

  return packages.length === 0 ? files : `${files}, and packages ${packages.join(', ')}`;
};

const ONE_FILE_HINT =
  'The cloud runs a metric as one JavaScript file. Use a package that is written in JavaScript only.';

/** Starts a sentence about a file: a package by its name, and the project's own file by its path. */
const nameUser = (module: BundledModule | undefined): string =>
  module?.package === undefined ? (module?.path ?? 'The build') : `Package ${module.package.name}`;

/** Refuses a file that Bun could only copy next to the JavaScript, such as a native addon. */
const refuseAsset = (
  script: string,
  asset: string,
  modules: ReadonlyMap<string, BundledModule>,
): MetricBuildError => {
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

/** Fails when the build still needs a module that the cloud runtime does not have. */
const refuseUnsupportedImports = (
  script: string,
  build: BunBuild,
  modules: ReadonlyMap<string, BundledModule>,
): MetricBuildError | undefined => {
  const reasons = findUnsupportedImports(build).map(({ importer, specifier, form }) => {
    const user = nameUser(modules.get(importer));

    return form === undefined
      ? `${user} imports ${specifier}, which the cloud runtime does not have.`
      : `${user} uses ${form} for ${specifier}, and the cloud runtime supports only static imports.`;
  });

  if (reasons.length === 0) return undefined;

  return new MetricBuildError(script, reasons[0]!, {
    details: { diagnostics: [...new Set(reasons)].map((message) => ({ message })) },
    hint: `A cloud metric can import these built-in modules: ${[...cloudBuiltins].join(', ')}.`,
  });
};

/** Packages whose only purpose is to load a compiled addon at run time, which Bun cannot see. */
const addonLoaders = new Set([
  '@mapbox/node-pre-gyp',
  'bindings',
  'node-gyp-build',
  'node-gyp-build-optional-packages',
]);

/** Returns the package that loads a compiled addon through one of the usual loader packages. */
const findAddonPackage = (
  { inputs }: BunBuild,
  modules: ReadonlyMap<string, BundledModule>,
): string | undefined => {
  for (const [importer, { imports }] of Object.entries(inputs)) {
    const user = modules.get(importer)?.package?.name;

    for (const { path } of imports) {
      const imported = modules.get(path)?.package?.name;

      if (imported !== undefined && imported !== user && addonLoaders.has(imported))
        return user ?? imported;
    }
  }

  return undefined;
};

/** Adds up what each package and project file contributes, largest first. */
const measureParts = (
  { bytesInOutput }: BunBuild,
  modules: ReadonlyMap<string, BundledModule>,
): MetricBuild['parts'] => {
  const sizes = new Map<string, number>();

  for (const [key, bytes] of bytesInOutput) {
    const module = modules.get(key);
    const name = module?.package?.name ?? module?.path;

    if (name !== undefined && bytes > 0) sizes.set(name, (sizes.get(name) ?? 0) + bytes);
  }

  return [...sizes]
    .map(([name, bytes]) => ({ name, bytes }))
    .sort((left, right) => right.bytes - left.bytes);
};

/** Folders of this machine whose names must not reach an upload. */
const localFolders = Effect.fn('localFolders')(function* (root: string) {
  const home = homedir();

  // The home folder can be a link, and Bun reports real paths. It can also be missing in CI.
  const realHome = yield* anchoredCall('realpath', home, () => realpath(home)).pipe(
    Effect.orElseSucceed(() => home),
  );

  return [root, home, realHome];
});

/** Bundles one script and checks that the result can run in the cloud and holds nothing local. */
const buildMetric = Effect.fn('buildMetric')(function* (
  { executable, root, folders }: { executable: string; root: string; folders: readonly string[] },
  script: string,
) {
  const build = yield* runBunBuild({ executable, root, script });
  // Ownership comes first, so a file from outside the project is reported before what is in it.
  const modules = yield* resolveBundledModules(root, script, build.inputs);
  const [asset] = build.assets;

  if (asset !== undefined) return yield* refuseAsset(script, asset, modules);
  const addon = findAddonPackage(build, modules);

  if (addon !== undefined)
    return yield* new MetricBuildError(script, `Package ${addon} loads a native addon.`, {
      hint: ONE_FILE_HINT,
    });

  const unsupported = refuseUnsupportedImports(script, build, modules);

  if (unsupported !== undefined) return yield* unsupported;
  const code = withPortablePaths(build.code, modules);
  const folder = findFolderPath(code, folders);

  if (folder !== undefined)
    return yield* new MetricBuildError(script, `The build contains the path ${folder}.`, {
      hint: 'Remove absolute paths and require.resolve() from the metric. A folder of this machine does not exist in the cloud.',
    });

  const files = [...modules.values()];

  const metricBuild: MetricBuild = {
    script,
    code,
    bytes: Buffer.byteLength(code, 'utf8'),
    projectFiles: files.flatMap((file) => (file.package === undefined ? [file.path] : [])).sort(),
    linkedFiles: files
      .flatMap((file) =>
        file.package !== undefined && isLinkedPackage(file.package) ? [file.path] : [],
      )
      .sort(),
    packages: [
      ...new Set(
        [...modules].flatMap(([key, file]) =>
          file.package !== undefined && (build.bytesInOutput.get(key) ?? 0) > 0
            ? [file.package.name]
            : [],
        ),
      ),
    ].sort(),
    parts: measureParts(build, modules),
  };

  if (metricBuild.bytes > PORTABLE_MAX_FILE_BYTES)
    return yield* new MetricBuildError(
      script,
      `The build is ${describeSize(metricBuild)}. The limit is ${formatBytes(PORTABLE_MAX_FILE_BYTES)}.`,
      { hint: 'Import only the functions you need, or use a smaller package.' },
    );

  return metricBuild;
});

/**
 * Bundles each metric script with its helpers and packages into one JavaScript file. The same
 * project, packages and Bun version give the same bytes on every machine.
 */
const buildCloudMetrics = Effect.fn('buildCloudMetrics')(function* (
  root: string,
  scripts: readonly string[],
) {
  if (scripts.length === 0) return [];
  const executable = yield* findBun(root);
  const folders = yield* localFolders(root);

  return yield* Effect.forEach(scripts, (script) =>
    buildMetric({ executable, root, folders }, script),
  );
});

export { buildCloudMetrics, describeContents, describeSize, type MetricBuild };
