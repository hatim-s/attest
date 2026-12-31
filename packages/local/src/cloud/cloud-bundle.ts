import { anchoredCall } from '../internal/open-anchored.js';
import * as Effect from 'effect/Effect';
import { readFile } from 'node:fs/promises';
import { parseWithSchema, portableProjectBundleSchema, tryOwned } from '@tasdiq/contracts';
import { EvalResolutionError, resolvePortableProject } from '@tasdiq/core';
import { LocalError } from '../errors/index.js';
import { schemaIssueDiagnostics } from '../internal/schema-issue-diagnostics.js';
import type { LoadedProject } from '../project/project-loader/index.js';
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

/** Reads a portable snapshot without traversing the project tree or resolving secret values. */
const createCloudBundle = Effect.fn('createCloudBundle')(function* (project: LoadedProject) {
  const files: Record<string, string> = {};

  for (const path of yield* projectFilePaths(project)) {
    const destination = yield* resolveSafeProjectPath(project.root, path);
    const bytes = yield* anchoredCall('readFile', destination, () => readFile(destination));

    const contents = yield* Effect.try({
      // Preserve a leading byte-order mark so the bundle's hash matches the on-disk file.
      try: () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      catch: () =>
        new LocalError('project_invalid', 'Cloud revisions support UTF-8 text files only.', {
          file: path,
        }),
    });

    if (contents.includes('\0')) {
      return yield* new LocalError(
        'project_invalid',
        'Cloud revisions support UTF-8 text files only.',
        { file: path },
      );
    }

    files[path] = contents;
  }

  const { agents, datasets, metrics, tests } = project;

  const parsed = parseWithSchema(portableProjectBundleSchema, {
    schema: 'tasdiq.project-bundle.v1',
    resources: { agents, datasets, metrics, tests, project: project.project },
    files,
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

  return parsed.value;
});

export { createCloudBundle };
