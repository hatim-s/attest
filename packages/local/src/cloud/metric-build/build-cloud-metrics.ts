import * as Effect from 'effect/Effect';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { PORTABLE_MAX_FILE_BYTES } from '@tasdiq/contracts';
import { anchoredCall } from '../../internal/open-anchored.js';
import { findBun, runBunBuild, type BunBuild } from './bun-build.js';
import { isLinkedPackage, resolveBundledModules, type BundledModule } from './bundled-modules.js';
import { MetricBuildError } from './metric-build-error.js';
import { withPortablePaths, withRuntimeDefaults } from './portable-output.js';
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
  /** Packages that add code to the build. */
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

/** Lists the files and packages in a build, so the user can check them before an upload. */
const describeContents = ({ bytes, projectFiles, linkedFiles, packages }: MetricBuild): string => {
  const files = `${formatBytes(bytes)} from ${[...projectFiles, ...linkedFiles].join(', ')}`;

  return packages.length === 0 ? files : `${files}, and packages ${packages.join(', ')}`;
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
  { executable, root, folders }: { executable: string; root: string; folders: readonly string[] },
  script: string,
) {
  const build = yield* runBunBuild({ executable, root, script });
  // Ownership comes first, so a file from outside the project is reported before what is in it.
  const modules = yield* resolveBundledModules(root, script, build.inputs);
  const refusal = refuseUnportableBuild(script, build, modules, folders);

  if (refusal !== undefined) return yield* refusal;
  const code = withRuntimeDefaults(withPortablePaths(build.code, modules));

  if (code === undefined)
    return yield* new MetricBuildError(script, 'This version of Bun bundles in an unknown way.', {
      hint: 'Use Bun 1.4, or a newer version of Tasdiq.',
    });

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
      [...modules].flatMap(([key, file]) =>
        file.package !== undefined && (build.bytesInOutput.get(key) ?? 0) > 0
          ? [file.package.name]
          : [],
      ),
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
  const executable = yield* findBun(root);
  const folders = yield* localFolders(root);

  return yield* Effect.forEach(scripts, (script) =>
    buildMetric({ executable, root, folders }, script),
  );
});

export { buildCloudMetrics, describeContents, describeSize, formatBytes, type MetricBuild };
