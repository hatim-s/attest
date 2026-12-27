import * as Effect from 'effect/Effect';
import {
  agentResourceSchema,
  type ProjectManifest,
  metricResourceSchema,
  projectManifestSchema,
  testResourceSchema,
} from '@attest/contracts';
import * as Schema from 'effect/Schema';

import { hashProjectManifest } from '@attest/core';
import {
  PROJECT_MANIFEST_FILE,
  discoverProject,
  type DiscoverProjectOptions,
} from '../discover-project.js';
import { ProjectLoadError } from '../project-errors.js';
import { validateProjectResources } from './project-validation.js';
import { loadDataset } from './dataset-loader.js';
import { loadJsonResource } from './source-loader.js';
import type {
  LoadedDatasetResource,
  LoadedJsonResource,
  LoadedProject,
  ProjectContentHashes,
} from './types.js';

/** Loads each manifest entry in order; failures stay in each result's diagnostics. */
const loadJsonResources = Effect.fn('loadJsonResources')(function* <Value>(
  root: string,
  entries:
    | ProjectManifest['resources']['agents']
    | ProjectManifest['resources']['tests']
    | ProjectManifest['resources']['metrics'],
  schema: Schema.ConstraintDecoder<Value>,
) {
  const loads: LoadedJsonResource<Value>[] = [];

  for (const entry of entries) {
    loads.push(yield* loadJsonResource(root, entry.path, entry.content_hash, schema));
  }

  return loads;
});

/** Lists the manifest ids whose files could not be read. Loads keep the order of the manifest. */
const unloadedIds = (
  entries: readonly { id: string }[],
  loads: readonly { value?: unknown }[],
): ReadonlySet<string> =>
  new Set(entries.flatMap(({ id }, index) => (loads[index]?.value === undefined ? [id] : [])));

/** Loads the complete project read model and rejects aggregate source-safe diagnostics. */
const loadProject = Effect.fn('loadProject')(function* (
  options: DiscoverProjectOptions = {},
): Effect.fn.Return<
  LoadedProject,
  | import('../../internal/open-anchored.js').AnchoredCleanupFailure
  | import('../../internal/open-anchored.js').AnchoredFileFailure
  | ProjectLoadError
> {
  const discovered = yield* discoverProject(options);

  const manifest = yield* loadJsonResource(
    discovered.root,
    PROJECT_MANIFEST_FILE,
    undefined,
    projectManifestSchema,
  );

  if (manifest.value === undefined || manifest.hash === undefined) {
    return yield* Effect.fail(
      new ProjectLoadError(
        'project_invalid',
        'Project manifest is invalid.',
        manifest.diagnostics,
        {},
      ),
    );
  }

  const { resources } = manifest.value;

  const agentLoads = yield* loadJsonResources(
    discovered.root,
    resources.agents,
    agentResourceSchema,
  );

  const testLoads = yield* loadJsonResources(discovered.root, resources.tests, testResourceSchema);
  const datasetLoads: LoadedDatasetResource[] = [];

  for (const entry of resources.datasets) {
    datasetLoads.push(yield* loadDataset(discovered.root, entry));
  }

  const metricLoads = yield* loadJsonResources(
    discovered.root,
    resources.metrics,
    metricResourceSchema,
  );

  const diagnostics = [
    ...agentLoads.flatMap(({ diagnostics: issues }) => issues),
    ...testLoads.flatMap(({ diagnostics: issues }) => issues),
    ...datasetLoads.flatMap(({ diagnostics: issues }) => issues),
    ...metricLoads.flatMap(({ diagnostics: issues }) => issues),
  ];

  const agents = agentLoads.flatMap(({ value }) => (value === undefined ? [] : [value]));
  const tests = testLoads.flatMap(({ value }) => (value === undefined ? [] : [value]));
  const datasets = datasetLoads.flatMap(({ value }) => (value === undefined ? [] : [value]));
  const metrics = metricLoads.flatMap(({ value }) => (value === undefined ? [] : [value]));

  const sources = {
    agents: agentLoads.flatMap(({ source, value }) => (value === undefined ? [] : [source])),
    datasets: datasetLoads.flatMap(({ source, value }) => (value === undefined ? [] : [source])),
    metrics: metricLoads.flatMap(({ source, value }) => (value === undefined ? [] : [source])),
    tests: testLoads.flatMap(({ source, value }) => (value === undefined ? [] : [source])),
  };

  const { validated, issues } = validateProjectResources(
    { agents, datasets, metrics, project: manifest.value, tests },
    sources,
    {
      agents: unloadedIds(resources.agents, agentLoads),
      datasets: unloadedIds(resources.datasets, datasetLoads),
      metrics: unloadedIds(resources.metrics, metricLoads),
      tests: unloadedIds(resources.tests, testLoads),
    },
  );

  diagnostics.push(...issues);

  if (diagnostics.length > 0 || !validated.ok) {
    const authoredErrors = diagnostics.filter(({ code }) => code !== 'content_hash_mismatch');
    const reported = authoredErrors.length > 0 ? authoredErrors : diagnostics;

    return yield* Effect.fail(
      new ProjectLoadError(
        'project_invalid',
        reported.length === 1 && reported[0]?.code === 'content_hash_mismatch'
          ? reported[0].message
          : 'Project files are invalid.',
        reported,
      ),
    );
  }

  const contentHashes: ProjectContentHashes = {
    agents: Object.fromEntries(agentLoads.map((loaded) => [loaded.value!.id, loaded.hash!])),
    datasets: Object.fromEntries(
      datasetLoads.map((loaded) => [
        loaded.value!.metadata.id,
        { data: loaded.dataHash!, metadata: loaded.metadataHash! },
      ]),
    ),
    manifest: manifest.hash,
    metrics: Object.fromEntries(metricLoads.map((loaded) => [loaded.value!.id, loaded.hash!])),
    tests: Object.fromEntries(testLoads.map((loaded) => [loaded.value!.id, loaded.hash!])),
  };

  return {
    ...validated.value,
    contentHashes,
    manifestPath: discovered.manifestPath,
    // Integrity hashes bind every persisted byte; the project projection excludes import time.
    projectHash: hashProjectManifest(
      validated.value.project,
      validated.value.datasets.map(({ metadata }) => metadata),
    ),
    root: discovered.root,
  };
});

export { loadProject };
