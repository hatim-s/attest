import * as Effect from 'effect/Effect';
import {
  CASE_SCHEMA_ID,
  DATASET_SCHEMA_ID,
  type CliWarning,
  type CommandRequest,
  type ProjectResources,
} from '@attest/contracts';
import { type TabularImportResult } from '@attest/core';

import { LocalError } from '../../errors/index.js';
import { type LoadedProject } from '../../project/project-loader/index.js';
import type { ProjectMutationRequest } from '../../project/transaction/index.js';
import { candidateFromLoadedProject } from '../project/load-command-project.js';
import { confirmationRequired } from '../shared/confirmation-required.js';
import type { MutationResource } from '../shared/command-result.js';
import { assertNewId, findResource, missingResource } from '../shared/resource-lookup.js';
import { attachCheck } from './attach-check.js';
import { editTest } from './edit-test.js';
import { runTabularImportAdapter } from './import/tabular-import-adapter.js';
import {
  assertDatasetRemovable,
  attachedDatasetTests,
  attachmentCases,
  caseWithGeneratedId,
  datasetImportCollisionContexts,
  findDataset,
} from './test-resources.js';

type TestAuthoringCommand = Extract<
  CommandRequest,
  {
    command:
      | 'test.add'
      | 'test.edit'
      | 'test.case.add'
      | 'test.case.import'
      | 'test.case.remove'
      | 'test.case.rename'
      | 'test.dataset.add'
      | 'test.dataset.attach'
      | 'test.dataset.detach'
      | 'test.dataset.import'
      | 'test.dataset.remove'
      | 'test.dataset.rename'
      | 'test.remove'
      | 'test.rename';
  }
>;

type TestMutationCommandOptions = {
  project?: string;
  preparedImportSource?: Uint8Array;
  readImportStdin: () => AsyncIterable<string | Uint8Array>;
  readStdin: () => Promise<string>;
  request: TestAuthoringCommand;
  workingDirectory: string;
};

type MutationBuildResult = {
  affectedTests?: string[];
  candidate: ProjectResources;
  importResult?: TabularImportResult;
  importedCaseCount?: number;
  renames?: ProjectMutationRequest['renames'];
  resource: MutationResource;
  warnings?: CliWarning[];
};

/** Warns about columns the CSV headers did not map, and about a test that should use a dataset. */
const importWarnings = (
  { counts, ignoredColumns }: TabularImportResult,
  target: 'dataset' | 'test',
): CliWarning[] => [
  ...(ignoredColumns.length === 0
    ? []
    : [
        {
          code: 'columns_ignored',
          message: `Left out these CSV columns: ${ignoredColumns.join(', ')}. Pass --map for every column to import.`,
        },
      ]),
  ...(target === 'test' && counts.read > 100
    ? [
        {
          code: 'direct_case_count_high',
          message: 'More than 100 direct cases were imported; prefer an attached dataset.',
        },
      ]
    : []),
];

/** Rejects a case the test already has, and says which one to change. */
const assertNewCase = Effect.fn('assertNewCase')(function* (
  test: ProjectResources['tests'][number],
  caseId: string,
  generated: boolean,
) {
  if (!test.cases.some(({ id }) => id === caseId)) return;

  return yield* new LocalError(
    'project_invalid',
    `Case ${caseId} already exists in test ${test.id}.`,
    {
      path: '/case/id',
      hint: generated
        ? 'The id comes from the content, so the same case is there already. To keep both, pass a case id after the test id.'
        : `Choose another case id, or remove the old case first with \`attest test case remove ${test.id} ${caseId} --yes\`.`,
    },
  );
});

/** Replaces an existing test after a command updates its cases or dataset attachments. */
const replaceTest = (candidate: ProjectResources, test: ProjectResources['tests'][number]) => ({
  ...candidate,
  tests: candidate.tests.map((entry) => (entry.id === test.id ? test : entry)),
});

/** Builds the complete candidate for one test/case/dataset command before any write occurs. */
const buildMutation = Effect.fn('buildMutation')(function* (
  loaded: LoadedProject,
  request: TestAuthoringCommand,
  options: TestMutationCommandOptions,
) {
  let candidate = candidateFromLoadedProject(loaded);

  switch (request.command) {
    case 'test.add': {
      yield* assertNewId('test', candidate.tests, request.test.id, {
        hint: `Run \`attest test edit ${request.test.id}\` to change an existing test.`,
        path: '/test/id',
      });
      yield* findResource('agent', candidate.agents, request.test.agent_id, '/test/agent_id');

      for (const [index, { metric_id }] of request.test.metrics.entries()) {
        yield* findResource(
          'metric',
          candidate.metrics,
          metric_id,
          `/test/metrics/${index}/metric_id`,
        );
      }

      const { case_import: caseImport, check } = request;
      const resource = { id: request.test.id, type: 'test' as const };

      const { metrics, test } =
        check === undefined
          ? { metrics: candidate.metrics, test: request.test }
          : yield* attachCheck(candidate.metrics, request.test, check);

      if (caseImport === undefined) {
        return {
          candidate: { ...candidate, metrics, tests: [...candidate.tests, test] },
          resource,
        } satisfies MutationBuildResult;
      }

      const imported = yield* runTabularImportAdapter({
        existingCases: test.cases,
        importOptions: caseImport.import,
        readImportStdin: options.readImportStdin,
        requestPaths: { options: '/case_import/import', source: '/case_import/source' },
        source: caseImport.source,
        workingDirectory: options.workingDirectory,
      });

      return {
        candidate: {
          ...candidate,
          metrics,
          tests: [...candidate.tests, { ...test, cases: imported.cases }],
        },
        importedCaseCount: imported.counts.inserted + imported.counts.updated,
        importResult: imported,
        resource,
        warnings: importWarnings(imported, 'test'),
      } satisfies MutationBuildResult;
    }

    case 'test.edit': {
      const test = yield* editTest(candidate, request);

      return {
        candidate: replaceTest(candidate, test),
        resource: { id: test.id, type: 'test' as const },
      } satisfies MutationBuildResult;
    }

    case 'test.rename': {
      let test = yield* findResource('test', candidate.tests, request.test_id);
      yield* assertNewId('test', candidate.tests, request.new_id);
      test = { ...test, id: request.new_id };
      candidate = {
        ...candidate,
        tests: candidate.tests.map((entry) => (entry.id === request.test_id ? test : entry)),
      };

      return {
        candidate,
        renames: [{ from: request.test_id, to: request.new_id, type: 'test' as const }],
        resource: { id: request.new_id, type: 'test' as const },
      } satisfies MutationBuildResult;
    }

    case 'test.remove': {
      yield* findResource('test', candidate.tests, request.test_id);
      candidate = {
        ...candidate,
        tests: candidate.tests.filter(({ id }) => id !== request.test_id),
      };

      return {
        candidate,
        resource: { id: request.test_id, type: 'test' as const },
      } satisfies MutationBuildResult;
    }

    case 'test.case.add': {
      let test = yield* findResource('test', candidate.tests, request.test_id);
      const testCase = caseWithGeneratedId(request.case);
      yield* assertNewCase(test, testCase.id, request.case.id === undefined);
      test = { ...test, cases: [...test.cases, testCase] };
      candidate = replaceTest(candidate, test);

      return {
        candidate,
        resource: { id: testCase.id, test_id: request.test_id, type: 'case' as const },
      } satisfies MutationBuildResult;
    }

    case 'test.case.import': {
      let test = yield* findResource('test', candidate.tests, request.test_id);
      const attachedCases = yield* attachmentCases(candidate, test);

      const imported = yield* runTabularImportAdapter({
        // Cases outside the direct import target that already resolve into its test.
        collisionContexts: [{ cases: attachedCases }],
        existingCases: test.cases,
        importOptions: request.import,
        preparedSource: options.preparedImportSource,
        readImportStdin: options.readImportStdin,
        source: request.source,
        workingDirectory: options.workingDirectory,
      });

      test = { ...test, cases: imported.cases };
      candidate = replaceTest(candidate, test);

      return {
        candidate,
        importedCaseCount: imported.counts.inserted + imported.counts.updated,
        importResult: imported,
        resource: { id: request.test_id, type: 'test' as const },
        warnings: importWarnings(imported, 'test'),
      } satisfies MutationBuildResult;
    }

    case 'test.case.rename': {
      let test = yield* findResource('test', candidate.tests, request.test_id);
      let testCase = yield* findResource('case', test.cases, request.case_id);
      yield* assertNewId('case', test.cases, request.new_id);
      testCase = { ...testCase, id: request.new_id };
      test = {
        ...test,
        cases: test.cases.map((entry) => (entry.id === request.case_id ? testCase : entry)),
      };
      candidate = replaceTest(candidate, test);

      return {
        candidate,
        resource: { id: request.new_id, test_id: request.test_id, type: 'case' as const },
      } satisfies MutationBuildResult;
    }

    case 'test.case.remove': {
      let test = yield* findResource('test', candidate.tests, request.test_id);
      yield* findResource('case', test.cases, request.case_id);

      test = { ...test, cases: test.cases.filter(({ id }) => id !== request.case_id) };
      candidate = replaceTest(candidate, test);

      return {
        candidate,
        resource: { id: request.case_id, test_id: request.test_id, type: 'case' as const },
      } satisfies MutationBuildResult;
    }

    case 'test.dataset.add': {
      let test = yield* findResource('test', candidate.tests, request.test_id);
      yield* assertNewId(
        'dataset',
        candidate.datasets.map(({ metadata }) => metadata),
        request.dataset.id,
        { path: '/dataset/id' },
      );
      candidate = {
        ...candidate,
        datasets: [...candidate.datasets, { cases: [], metadata: request.dataset }],
      };
      test = { ...test, datasets: [...test.datasets, { dataset_id: request.dataset.id }] };
      candidate = replaceTest(candidate, test);

      return {
        candidate,
        resource: { id: request.dataset.id, type: 'dataset' as const },
      } satisfies MutationBuildResult;
    }

    case 'test.dataset.import': {
      let test = yield* findResource('test', candidate.tests, request.test_id);
      const existing = candidate.datasets.find(({ metadata }) => metadata.id === request.as);
      const affectedTests = attachedDatasetTests(candidate, request.as);
      const consumerTests = [...new Set([...affectedTests, request.test_id])].sort();

      if (existing !== undefined && request.import.sync !== 'upsert') {
        return yield* new LocalError(
          'project_invalid',
          `Dataset ${request.as} already exists; import will not silently replace it.`,
          {
            path: '--sync',
            hint: 'Pass --sync upsert to select explicit dataset update semantics.',
            details: { affected_test_ids: consumerTests },
          },
        );
      }

      if (
        existing !== undefined &&
        affectedTests.some((id) => id !== request.test_id) &&
        request.dry_run !== true &&
        request.yes !== true
      ) {
        return yield* confirmationRequired(
          `Other tests use dataset ${request.as} too, so updating it needs confirmation.`,
          { affected_test_ids: consumerTests },
        );
      }

      const collisionContexts = yield* datasetImportCollisionContexts(
        candidate,
        request.as,
        request.test_id,
      );

      const imported = yield* runTabularImportAdapter({
        collisionContexts,
        existingCases: existing?.cases,
        importOptions: request.import,
        preparedSource: options.preparedImportSource,
        readImportStdin: options.readImportStdin,
        source: request.source,
        workingDirectory: options.workingDirectory,
      });

      let provenance: NonNullable<ProjectResources['datasets'][number]['metadata']['provenance']> =
        {
          source_type: imported.format,
          mapping: imported.mappings,
          imported_at: new Date().toISOString(),
          source_content_hash: imported.sourceHash,
          counts: imported.counts,
        };

      if (request.import.key !== undefined) {
        provenance = { ...provenance, key_field: request.import.key };
      }

      const importedDataset = {
        cases: imported.cases,
        metadata: {
          schema: DATASET_SCHEMA_ID,
          case_schema: CASE_SCHEMA_ID,
          id: request.as,
          name: request.name ?? existing?.metadata.name ?? request.as,
          case_count: imported.cases.length,
          provenance: provenance,
        },
      };

      if (existing === undefined)
        candidate = { ...candidate, datasets: [...candidate.datasets, importedDataset] };
      else
        candidate = {
          ...candidate,
          datasets: candidate.datasets.map((entry) =>
            entry === existing ? importedDataset : entry,
          ),
        };

      if (!test.datasets.some(({ dataset_id }) => dataset_id === request.as)) {
        test = { ...test, datasets: [...test.datasets, { dataset_id: request.as }] };
        candidate = replaceTest(candidate, test);
      }

      return {
        affectedTests:
          existing !== undefined && consumerTests.length > 1 ? consumerTests : undefined,
        candidate,
        importedCaseCount: imported.counts.inserted + imported.counts.updated,
        importResult: imported,
        resource: { id: request.as, type: 'dataset' as const },
        warnings: importWarnings(imported, 'dataset'),
      } satisfies MutationBuildResult;
    }

    case 'test.dataset.attach': {
      let test = yield* findResource('test', candidate.tests, request.test_id);
      yield* findDataset(candidate, request.dataset_id);
      let attachment: (typeof test.datasets)[number] = { dataset_id: request.dataset_id };

      if (request.tags !== undefined) attachment = { ...attachment, tags: request.tags };
      test = { ...test, datasets: [...test.datasets, attachment] };
      candidate = replaceTest(candidate, test);

      return {
        candidate,
        resource: { id: request.dataset_id, type: 'dataset' as const },
      } satisfies MutationBuildResult;
    }

    case 'test.dataset.detach': {
      let test = yield* findResource('test', candidate.tests, request.test_id);

      if (!test.datasets.some(({ dataset_id }) => dataset_id === request.dataset_id)) {
        return yield* missingResource('dataset', request.dataset_id, {
          available: test.datasets.map(({ dataset_id }) => dataset_id),
        });
      }

      test = {
        ...test,
        datasets: test.datasets.filter(({ dataset_id }) => dataset_id !== request.dataset_id),
      };
      candidate = replaceTest(candidate, test);

      return {
        candidate,
        resource: { id: request.dataset_id, type: 'dataset' as const },
      } satisfies MutationBuildResult;
    }

    case 'test.dataset.rename': {
      let dataset = yield* findDataset(candidate, request.dataset_id);
      yield* assertNewId(
        'dataset',
        candidate.datasets.map(({ metadata }) => metadata),
        request.new_id,
      );
      dataset = { ...dataset, metadata: { ...dataset.metadata, id: request.new_id } };
      candidate = {
        ...candidate,
        datasets: candidate.datasets.map((entry) =>
          entry.metadata.id === request.dataset_id ? dataset : entry,
        ),
        tests: candidate.tests.map((test) => ({
          ...test,
          datasets: test.datasets.map((attachment) =>
            attachment.dataset_id === request.dataset_id
              ? { ...attachment, dataset_id: request.new_id }
              : attachment,
          ),
        })),
      };

      return {
        candidate,
        renames: [{ from: request.dataset_id, to: request.new_id, type: 'dataset' as const }],
        resource: { id: request.new_id, type: 'dataset' as const },
      } satisfies MutationBuildResult;
    }

    case 'test.dataset.remove': {
      yield* assertDatasetRemovable(candidate, request.dataset_id);
      candidate = {
        ...candidate,
        datasets: candidate.datasets.filter(({ metadata }) => metadata.id !== request.dataset_id),
      };

      return {
        candidate,
        resource: { id: request.dataset_id, type: 'dataset' as const },
      } satisfies MutationBuildResult;
    }
  }
});

export { buildMutation, type TestAuthoringCommand, type TestMutationCommandOptions };
