import { anchoredCall } from '../internal/open-anchored.js';
import * as Effect from 'effect/Effect';
import { readFile } from 'node:fs/promises';
import {
  parseWithSchema,
  PORTABLE_MAX_FILE_BYTES,
  PORTABLE_MAX_FILES,
  PORTABLE_MAX_TOTAL_FILE_BYTES,
  portableProjectBundleSchema,
  tryOwned,
} from '@tasdiq/contracts';
import { EvalResolutionError, needsMetricBuild, resolvePortableProject } from '@tasdiq/core';
import { LocalError } from '../errors/index.js';
import { schemaIssueDiagnostics } from '../internal/schema-issue-diagnostics.js';
import type { LoadedProject } from '../project/project-loader/index.js';
import {
  buildCloudMetrics,
  describeSize,
  formatBytes,
  refuseUnportableScript,
  type MetricBuild,
} from './metric-build/index.js';
import { resolveSafeProjectPath } from '../project/transaction/project-path.js';

/** Lists only authored resources and explicitly referenced custom metric entrypoints. */
const projectFilePaths = Effect.fn('projectFilePaths')(function* (project: LoadedProject) {
  const resources = project.project.resources;

  const paths = new Set([
    'tasdiq.project.json',
    ...resources.agents.map(({ path }) => path),
    ...resources.tests.map(({ path }) => path),
    ...resources.metrics.map(({ path }) => path),
    ...resources.datasets.flatMap(({ metadata_path, data_path }) => [metadata_path, data_path]),
  ]);

  for (const metric of project.metrics) {
    if (metric.definition.kind !== 'exec') continue;
    const script = metric.definition.argv[1];

    if (script === undefined) {
      return yield* new LocalError(
        'project_invalid',
        `Metric ${metric.id} needs a script entrypoint.`,
      );
    }

    paths.add(script);
  }

  return [...paths].sort();
});

/** Reads one authored file that the revision will hold. */
const readBundleFile = Effect.fn('readBundleFile')(function* (root: string, path: string) {
  const destination = yield* resolveSafeProjectPath(root, path);
  const bytes = yield* anchoredCall('readFile', destination, () => readFile(destination));

  const unsupported = () =>
    new LocalError('project_invalid', 'Cloud revisions support UTF-8 text files only.', {
      file: path,
    });

  const contents = yield* Effect.try({
    // Preserve a leading byte-order mark so the bundle's hash matches the on-disk file.
    try: () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: unsupported,
  });

  if (contents.includes('\0')) return yield* unsupported();

  return contents;
});

/** Finds two files or folders whose paths differ only in case, which macOS cannot keep apart. */
const findCaseCollision = (paths: readonly string[]): [string, string] | undefined => {
  const spellings = new Map<string, string>();

  for (const path of paths) {
    const segments = path.split('/');

    for (const length of segments.keys()) {
      const ancestor = segments.slice(0, length + 1).join('/');
      const known = spellings.get(ancestor.toLowerCase());

      if (known !== undefined && known !== ancestor) return [known, ancestor];
      spellings.set(ancestor.toLowerCase(), ancestor);
    }
  }

  return undefined;
};

/** Refuses a revision that is over a limit, and names the metric builds that take part in it. */
const refuseLargeBundle = (reason: string, builds: readonly MetricBuild[]): LocalError => {
  const diagnostics = [...builds]
    .sort((left, right) => right.bytes - left.bytes)
    .map((build) => ({
      source: build.script,
      message: `bundles ${build.projectFiles.length} project files into ${describeSize(build)}`,
    }));

  return new LocalError('project_invalid', reason, {
    details: diagnostics.length === 0 ? undefined : { diagnostics },
    hint:
      diagnostics.length === 0
        ? 'Reduce authored dataset or metric source size before pushing.'
        : 'Import only the functions you need, use a smaller package, or reduce dataset and metric source size.',
  });
};

/**
 * Reads a portable snapshot without traversing the project tree or resolving secret values.
 * TypeScript metrics that import a helper or a package are bundled, and the project files in those
 * builds join the snapshot.
 */
const createCloudBundle = Effect.fn('createCloudBundle')(function* (project: LoadedProject) {
  const contents = new Map<string, string>();
  const authoredPaths = yield* projectFilePaths(project);

  for (const path of authoredPaths) contents.set(path, yield* readBundleFile(project.root, path));

  const bundledScripts: string[] = [];

  for (const path of authoredPaths) {
    if (!path.endsWith('.ts')) continue;
    const source = contents.get(path)!;

    if (needsMetricBuild(source)) {
      bundledScripts.push(path);
      continue;
    }

    const refusal = refuseUnportableScript(project.root, path, source);

    if (refusal !== undefined) return yield* refusal;
  }

  const builds = yield* buildCloudMetrics(project.root, bundledScripts);

  for (const { script, projectFiles } of builds) {
    for (const path of projectFiles) {
      const text = contents.get(path) ?? (yield* readBundleFile(project.root, path));
      const bytes = Buffer.byteLength(text, 'utf8');

      // Bun can take little from a large data file, but the whole file is uploaded.
      if (bytes > PORTABLE_MAX_FILE_BYTES)
        return yield* new LocalError(
          'project_invalid',
          `Metric script ${script} imports ${path}, which is ${formatBytes(bytes)}. An uploaded file can have ${formatBytes(PORTABLE_MAX_FILE_BYTES)}.`,
          { file: path, hint: 'Split the file, or keep only what the metric uses.' },
        );

      contents.set(path, text);
    }
  }

  const collision = findCaseCollision([...contents.keys()]);

  if (collision !== undefined)
    return yield* new LocalError(
      'project_invalid',
      `${collision.join(' and ')} differ only in upper and lower case, so some computers cannot hold both.`,
      { hint: 'Use one spelling in every import, or rename one of them.' },
    );

  if (builds.length > 0 && contents.size > PORTABLE_MAX_FILES)
    return yield* refuseLargeBundle(
      `The project uploads ${contents.size} files. A cloud revision can hold ${PORTABLE_MAX_FILES}.`,
      builds,
    );

  const files = Object.fromEntries(
    [...contents.keys()].sort().map((path) => [path, contents.get(path)!]),
  );

  const totalBytes = [...contents.values(), ...builds.map(({ code }) => code)].reduce(
    (total, text) => total + Buffer.byteLength(text, 'utf8'),
    0,
  );

  if (builds.length > 0 && totalBytes > PORTABLE_MAX_TOTAL_FILE_BYTES)
    return yield* refuseLargeBundle(
      `The project's files and metric builds are larger than the ${PORTABLE_MAX_TOTAL_FILE_BYTES / 1024 ** 2} MiB that a cloud revision can hold.`,
      builds,
    );

  const { agents, datasets, metrics, tests } = project;

  const parsed = parseWithSchema(portableProjectBundleSchema, {
    schema: 'tasdiq.project-bundle.v1',
    resources: { agents, datasets, metrics, tests, project: project.project },
    files,
    metric_builds:
      builds.length === 0
        ? undefined
        : Object.fromEntries(builds.map(({ script, code }) => [script, code])),
  });

  if (!parsed.ok) {
    return yield* new LocalError(
      'project_invalid',
      'Project cannot be uploaded as a cloud revision.',
      {
        details: { diagnostics: schemaIssueDiagnostics(parsed.error.issues) },
        hint: 'Keep custom metric code under tasdiq/metrics/code and remove secrets from authored files.',
      },
    );
  }

  yield* tryOwned(EvalResolutionError, () => resolvePortableProject(parsed.value));

  return { bundle: parsed.value, builds };
});

export { createCloudBundle, refuseLargeBundle };
