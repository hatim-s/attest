import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { readdir } from 'node:fs/promises';
import {
  agentResourceSchema,
  metricResourceSchema,
  projectManifestSchema,
  testResourceSchema,
  type ProjectResources,
} from '@attest/contracts';

import { anchoredCall } from '../../internal/open-anchored.js';
import { PROJECT_MANIFEST_FILE } from '../discover-project.js';
import { ProjectLoadError, type ProjectDiagnostic } from '../project-errors.js';
import { resolveContainedPath } from '../project-path.js';
import { loadDataset } from '../project-loader/dataset-loader.js';
import { loadJsonResource } from '../project-loader/source-loader.js';
import { resolveSafeProjectPath } from './project-path.js';
import { ProjectTransactionError } from './project-transaction-error.js';

/** Scans one canonical authored directory without traversing links or nested directories. */
const listSources = Effect.fn('listSources')(function* (root: string, directory: string) {
  const path = yield* resolveContainedPath(root, directory, {
    expect: 'directory',
    problem: (kind) =>
      new ProjectTransactionError('project_invalid', `Unsafe resource directory (${kind}).`, {
        path: directory,
      }),
  });

  return yield* anchoredCall('readdir', path, () => readdir(path)).pipe(
    Effect.catch((error) => (error.code === 'ENOENT' ? Effect.succeed([]) : Effect.fail(error))),
    Effect.map((names) => names.sort()),
  );
});

const scanJsonResources = Effect.fn('scanJsonResources')(function* <
  Resource extends { id: string },
>(
  root: string,
  directory: string,
  schema: Schema.ConstraintDecoder<Resource>,
  diagnostics: ProjectDiagnostic[],
) {
  const resources: Resource[] = [];

  for (const name of yield* listSources(root, directory)) {
    if (!name.endsWith('.json')) continue;
    const path = `${directory}/${name}`;
    yield* resolveSafeProjectPath(root, path);
    const loaded = yield* loadJsonResource(root, path, undefined, schema);
    diagnostics.push(...loaded.diagnostics);

    if (loaded.value === undefined) continue;

    if (name !== `${loaded.value.id}.json`)
      diagnostics.push({
        code: 'schema_invalid',
        path: '/id',
        source: path,
        message: 'Resource id must match its filename.',
      });

    resources.push(loaded.value);
  }

  return resources;
});

/** Loads manifest metadata and the current authored files independently of the recorded hashes. */
const scanAuthoredProject = Effect.fn('scanAuthoredProject')(function* (root: string) {
  yield* resolveSafeProjectPath(root, PROJECT_MANIFEST_FILE);

  const manifest = yield* loadJsonResource(
    root,
    PROJECT_MANIFEST_FILE,
    undefined,
    projectManifestSchema,
  );

  if (manifest.value === undefined || manifest.hash === undefined)
    return yield* new ProjectLoadError(
      'project_invalid',
      'Project manifest is invalid.',
      manifest.diagnostics,
    );

  const diagnostics: ProjectDiagnostic[] = [];
  const agents = yield* scanJsonResources(root, 'attest/agents', agentResourceSchema, diagnostics);

  const metrics = yield* scanJsonResources(
    root,
    'attest/metrics',
    metricResourceSchema,
    diagnostics,
  );

  const tests = yield* scanJsonResources(root, 'attest/tests', testResourceSchema, diagnostics);
  const names = new Set(yield* listSources(root, 'attest/datasets'));
  const datasets: ProjectResources['datasets'][number][] = [];

  const datasetIds = new Set(
    [...names].flatMap((name) => {
      if (name.endsWith('.meta.json')) return [name.slice(0, -'.meta.json'.length)];

      if (name.endsWith('.jsonl')) return [name.slice(0, -'.jsonl'.length)];

      return [];
    }),
  );

  for (const id of datasetIds) {
    const name = `${id}.meta.json`;
    const rows = `${id}.jsonl`;

    if (!names.has(name) || !names.has(rows)) {
      diagnostics.push({
        code: 'source_missing',
        source: `attest/datasets/${names.has(name) ? rows : name}`,
        message: 'Dataset file is missing. Restore it or remove both dataset files.',
      });
      continue;
    }

    const metadataPath = `attest/datasets/${name}`;
    const dataPath = `attest/datasets/${rows}`;
    yield* resolveSafeProjectPath(root, metadataPath);
    yield* resolveSafeProjectPath(root, dataPath);
    const loaded = yield* loadDataset(root, { metadata_path: metadataPath, data_path: dataPath });
    diagnostics.push(...loaded.diagnostics);

    if (loaded.value === undefined) continue;

    if (loaded.value.metadata.id !== id)
      diagnostics.push({
        code: 'schema_invalid',
        path: '/id',
        source: metadataPath,
        message: 'Dataset id must match its filename.',
      });

    datasets.push(loaded.value);
  }

  if (diagnostics.length > 0)
    return yield* new ProjectLoadError(
      'project_invalid',
      'Authored project files are invalid.',
      diagnostics,
    );

  return {
    project: { project: manifest.value, agents, metrics, tests, datasets },
    manifestHash: manifest.hash,
  };
});

export { scanAuthoredProject };
