import * as Effect from 'effect/Effect';
import type { ProjectResources } from '@tasdiq/contracts';

import { LocalError } from '../../errors/index.js';
import { type LoadedProject } from '../../project/project-loader/index.js';
import { candidateFromLoadedProject } from '../project/load-command-project.js';
import { assertNewId, findResource, missingResource } from '../shared/resource-lookup.js';
import { buildDatasetImport } from './build-dataset-import.js';
import { buildTestAdd } from './build-test-add.js';
import { editTest } from './edit-test.js';
import { importWarnings } from './import/import-warnings.js';
import { runTabularImportAdapter } from './import/tabular-import-adapter.js';
import type {
  MutationBuildResult,
  TestAuthoringCommand,
  TestMutationCommandOptions,
} from './test-mutation-types.js';
import {
  assertDatasetRemovable,
  attachmentCases,
  caseWithGeneratedId,
  findDataset,
  replaceTest,
} from './test-resources.js';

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
        : `Choose another case id, or remove the old case first with \`tasdiq test case remove ${test.id} ${caseId} --yes\`.`,
    },
  );
});

/** Builds the complete candidate for one test/case/dataset command before any write occurs. */
const buildMutation = Effect.fn('buildMutation')(function* (
  loaded: LoadedProject,
  request: TestAuthoringCommand,
  options: TestMutationCommandOptions,
) {
  let candidate = candidateFromLoadedProject(loaded);

  switch (request.command) {
    case 'test.add':
      return yield* buildTestAdd(candidate, request, options);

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

    case 'test.dataset.import':
      return yield* buildDatasetImport(candidate, request, options);

    case 'test.dataset.attach': {
      let test = yield* findResource('test', candidate.tests, request.test_id);
      yield* findDataset(candidate, request.dataset_id);

      if (test.datasets.some(({ dataset_id }) => dataset_id === request.dataset_id)) {
        return yield* new LocalError(
          'project_invalid',
          `Dataset ${request.dataset_id} is already attached to test ${test.id}.`,
          {
            path: '/dataset_id',
            hint: `To change its tags, run \`tasdiq test dataset detach ${test.id} ${request.dataset_id}\` first.`,
          },
        );
      }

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

export { buildMutation };
