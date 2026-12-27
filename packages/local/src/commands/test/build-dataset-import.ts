import {
  CASE_SCHEMA_ID,
  DATASET_SCHEMA_ID,
  type DatasetResource,
  type ProjectResources,
} from '@tasdiq/contracts';
import type { TabularImportResult } from '@tasdiq/core';
import * as Effect from 'effect/Effect';

import { LocalError } from '../../errors/index.js';
import { confirmationRequired } from '../shared/confirmation-required.js';
import { findResource } from '../shared/resource-lookup.js';
import { importWarnings } from './import/import-warnings.js';
import { runTabularImportAdapter } from './import/tabular-import-adapter.js';
import type {
  MutationBuildResult,
  TestMutationCommandOptions,
  TestRequest,
} from './test-mutation-types.js';
import {
  attachedDatasetTests,
  datasetImportCollisionContexts,
  replaceTest,
} from './test-resources.js';

type DatasetImportRequest = TestRequest<'test.dataset.import'>;

/** Refuses to change a dataset that exists until the caller says how, and agrees for other tests. */
const assertDatasetChange = Effect.fn('assertDatasetChange')(function* (
  request: DatasetImportRequest,
  attachedTests: readonly string[],
  affectedTests: readonly string[],
) {
  const { dataset_id: datasetId, import: policy } = request;

  if (policy.on_conflict === undefined || policy.on_conflict === 'error') {
    return yield* new LocalError('project_invalid', `Dataset ${datasetId} already exists.`, {
      path: '/import/on_conflict',
      hint: 'Pass --on-conflict update to change its cases, or --on-conflict skip to add only new ones.',
      details: { affected_test_ids: affectedTests },
    });
  }

  if (
    attachedTests.some((id) => id !== request.test_id) &&
    request.dry_run !== true &&
    request.yes !== true
  ) {
    return yield* confirmationRequired(
      `Other tests use dataset ${datasetId} too, so updating it needs confirmation.`,
      { affected_test_ids: affectedTests },
    );
  }
});

/** Records where the cases came from next to the dataset. */
const datasetMetadata = (
  request: DatasetImportRequest,
  imported: TabularImportResult,
  existingName: string | undefined,
): DatasetResource => {
  let provenance: NonNullable<DatasetResource['provenance']> = {
    source_type: imported.format,
    mapping: imported.mappings,
    imported_at: new Date().toISOString(),
    source_content_hash: imported.sourceHash,
    counts: imported.counts,
  };

  // The project hash refuses a field that is present without a value.
  if (request.import.key !== undefined)
    provenance = { ...provenance, key_field: request.import.key };

  return {
    schema: DATASET_SCHEMA_ID,
    case_schema: CASE_SCHEMA_ID,
    id: request.dataset_id,
    name: request.name ?? existingName ?? request.dataset_id,
    case_count: imported.cases.length,
    provenance,
  };
};

/** Imports cases into a new or an existing dataset, and attaches it to the test. */
const buildDatasetImport = Effect.fn('buildDatasetImport')(function* (
  project: ProjectResources,
  request: DatasetImportRequest,
  options: TestMutationCommandOptions,
) {
  const { dataset_id: datasetId } = request;
  const test = yield* findResource('test', project.tests, request.test_id);
  const existing = project.datasets.find(({ metadata }) => metadata.id === datasetId);
  const attachedTests = attachedDatasetTests(project, datasetId);
  const affectedTests = [...new Set([...attachedTests, request.test_id])].sort();

  if (existing !== undefined) yield* assertDatasetChange(request, attachedTests, affectedTests);

  const imported = yield* runTabularImportAdapter({
    collisionContexts: yield* datasetImportCollisionContexts(project, datasetId, request.test_id),
    existingCases: existing?.cases,
    importOptions: request.import,
    preparedSource: options.preparedImportSource,
    readImportStdin: options.readImportStdin,
    source: request.source,
    workingDirectory: options.workingDirectory,
  });

  const dataset = {
    cases: imported.cases,
    metadata: datasetMetadata(request, imported, existing?.metadata.name),
  };

  const candidate = {
    ...project,
    datasets:
      existing === undefined
        ? [...project.datasets, dataset]
        : project.datasets.map((entry) => (entry === existing ? dataset : entry)),
  };

  return {
    affectedTests: existing !== undefined && affectedTests.length > 1 ? affectedTests : undefined,
    candidate: attachedTests.includes(test.id)
      ? candidate
      : replaceTest(candidate, {
          ...test,
          datasets: [...test.datasets, { dataset_id: datasetId }],
        }),
    importResult: imported,
    resource: { id: datasetId, type: 'dataset' as const },
    warnings: importWarnings(imported, 'dataset'),
  } satisfies MutationBuildResult;
});

export { buildDatasetImport };
