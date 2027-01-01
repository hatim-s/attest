import * as Effect from 'effect/Effect';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { PORTABLE_MAX_FILE_BYTES } from '@tasdiq/contracts';
import { LocalError } from '../../errors/index.js';
import { anchoredCall } from '../../internal/open-anchored.js';
import {
  findBun,
  rebuildWithProjectOptions,
  runBunBuild,
  type BunBuild,
  type InstalledBun,
} from './bun-build.js';
import {
  isLinkedPackage,
  readNearestManifest,
  resolveBundledModules,
  type BundledModule,
} from './bundled-modules.js';
import { MetricBuildError } from './metric-build-error.js';
import { withPortablePaths } from './portable-output.js';
import { listCommonJsFiles, withRuntimeDefaults } from './runtime-defaults.js';
import { refuseUnportableBuild } from './unportable-build.js';

type MetricBuild = {
  /** The metric's script, which the build replaces when the metric runs in the cloud. */
  script: string;
  code: string;
  bytes: number;
  /** The project's own files in the build, which are uploaded too so that pull can restore them. */
  projectFiles: string[];
  /**
   * Files of packages that are linked from a source folder, so nobody published them. These are
   * their real paths from the project, so that the user can find and read them.
   */
  linkedFiles: string[];
  /** Packages that Bun read. Its own report can miss one that adds only a value, such as an enum. */
  packages: string[];
  /** What takes up the build, largest first. */
  parts: { name: string; bytes: number }[];
};

/** Formats a size for a message, such as `24 KiB`. Rounds up, so a size over a limit looks over it. */
const formatBytes = (bytes: number): string =>
  bytes < 1024 ** 2
    ? `${Math.ceil(bytes / 1024)} KiB`
    : `${Math.ceil((bytes / 1024 ** 2) * 100) / 100} MiB`;

/** Describes the size of a build and its largest parts. */
const describeSize = ({ bytes, parts }: MetricBuild): string =>
  `${formatBytes(bytes)}, most of it from ${parts
    .slice(0, 3)
    .map((part) => `${part.name} (${formatBytes(part.bytes)})`)
    .join(', ')}`;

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

const uniqueSorted = (values: readonly string[]): string[] => [...new Set(values)].sort();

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
  { bun, root, folders }: { bun: InstalledBun; root: string; folders: readonly string[] },
  script: string,
) {
  const options = { executable: bun.executable, root, script };
  let build = yield* runBunBuild(options);
  // Ownership comes first, so a file from outside the project is reported before what is in it.
  let modules = yield* resolveBundledModules(root, script, build.inputs);

  // A linked package can have path aliases of its own. The project's options would replace them, and
  // Bun's report does not always show that an alias then led to another file.
  if (![...modules.values()].some((file) => file.package && isLinkedPackage(file.package))) {
    const rebuilt = yield* rebuildWithProjectOptions(options, build);

    if (rebuilt !== undefined) {
      build = rebuilt;
      modules = yield* resolveBundledModules(root, script, build.inputs);
    }
  }

  const refusal = refuseUnportableBuild(script, build, modules, { root, folders });

  if (refusal !== undefined) return yield* refusal;
  const keys = new Set(modules.keys());
  const filesInModulePackages = new Set<string>();

  for (const key of listCommonJsFiles(build.code, keys)) {
    if ((yield* readNearestManifest(resolve(root, key))).type === 'module')
      filesInModulePackages.add(key);
  }

  const bundled = withRuntimeDefaults(build.code, keys, filesInModulePackages);

  if (bundled === undefined)
    return yield* new LocalError(
      'metric_infrastructure_failed',
      `Bun ${bun.version} bundles CommonJS packages in a way that this version of Tasdiq does not know, so a metric could score differently in the cloud.`,
      {
        hint: 'Update Tasdiq with `npm install -g @tasdiq/cli@latest` and push again. If that does not help, install the Bun version that Tasdiq is tested with: `npm install -g bun@1.4.5`.',
        retryable: false,
      },
    );

  const code = withPortablePaths(bundled, modules);
  const files = [...modules.values()];

  const metricBuild: MetricBuild = {
    script,
    code,
    bytes: Buffer.byteLength(code, 'utf8'),
    projectFiles: uniqueSorted(
      files.flatMap((file) => (file.package === undefined ? [file.path] : [])),
    ),
    linkedFiles: uniqueSorted(
      [...modules].flatMap(([key, file]) =>
        file.package !== undefined && isLinkedPackage(file.package) ? [key] : [],
      ),
    ),
    packages: uniqueSorted(
      files.flatMap((file) => (file.package === undefined ? [] : [file.package.name])),
    ),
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
 * files, packages, `tsconfig.json` and Bun version give the same bytes on every machine.
 */
const buildCloudMetrics = Effect.fn('buildCloudMetrics')(function* (
  root: string,
  scripts: readonly string[],
) {
  if (scripts.length === 0) return [];
  const bun = yield* findBun(root);
  const folders = yield* localFolders(root);

  return yield* Effect.forEach(scripts, (script) => buildMetric({ bun, root, folders }, script));
});

export { buildCloudMetrics, describeSize, formatBytes, type MetricBuild };
