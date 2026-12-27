import * as Effect from 'effect/Effect';
import type {
  CommandResult,
  TestCaseListResult,
  TestCaseShowResult,
} from '../shared/command-result.js';
import { loadCommandProject } from '../project/load-command-project.js';

import { findResource } from '../shared/resource-lookup.js';
import { assertDatasetRemovable } from './test-resources.js';

type TestReadCommandOptions = {
  caseId?: string;
  project?: string;
  testId?: string;
  workingDirectory: string;
};

/** Performs reference validation before a destructive dataset confirmation prompt. */
const runTestDatasetRemovePreflight = Effect.fn('runTestDatasetRemovePreflight')(function* (
  options: TestReadCommandOptions & { datasetId: string },
) {
  const loaded = yield* loadCommandProject(options);

  yield* assertDatasetRemovable(loaded, options.datasetId);
});

/** Lists direct cases only; attached dataset rows remain visible through dataset inspection. */
const runTestCaseListCommand = Effect.fn('runTestCaseListCommand')(function* (
  options: TestReadCommandOptions & { testId: string },
) {
  const loaded = yield* loadCommandProject(options);

  const test = yield* findResource('test', loaded.tests, options.testId);

  const items = test.cases.map(({ folder, id, tags }) => {
    const item: TestCaseListResult['items'][number] = { id };

    if (tags !== undefined) item.tags = tags;

    if (folder !== undefined) item.folder = folder;

    return item;
  });

  return {
    operation: 'test-case-list' as const,
    projectHashBefore: loaded.projectHash,
    projectHashAfter: loaded.projectHash,
    result: { resource_type: 'case', test_id: test.id, items },
  } satisfies CommandResult<'test-case-list', TestCaseListResult>;
});

/** Shows one direct case without resolving or copying attached dataset rows. */
const runTestCaseShowCommand = Effect.fn('runTestCaseShowCommand')(function* (
  options: TestReadCommandOptions & { caseId: string; testId: string },
) {
  const loaded = yield* loadCommandProject(options);

  const test = yield* findResource('test', loaded.tests, options.testId);
  const testCase = yield* findResource('case', test.cases, options.caseId);

  return {
    operation: 'test-case-show' as const,
    projectHashBefore: loaded.projectHash,
    projectHashAfter: loaded.projectHash,
    result: { resource_type: 'case', test_id: test.id, resource: testCase },
  } satisfies CommandResult<'test-case-show', TestCaseShowResult>;
});

export { runTestCaseListCommand, runTestCaseShowCommand, runTestDatasetRemovePreflight };
