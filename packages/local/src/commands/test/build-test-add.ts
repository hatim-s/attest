import {
  parseWithSchema,
  testCheckSchema,
  type CliWarning,
  type ProjectResources,
  type TestCase,
  type TestCheck,
} from '@attest/contracts';
import * as Effect from 'effect/Effect';

import { LocalError } from '../../errors/index.js';
import { assertNewId, findResource } from '../shared/resource-lookup.js';
import { attachCheck } from './attach-check.js';
import { importWarnings } from './import/import-warnings.js';
import { runTabularImportAdapter } from './import/tabular-import-adapter.js';
import type {
  MutationBuildResult,
  TestMutationCommandOptions,
  TestRequest,
} from './test-mutation-types.js';
import { attachmentCases, findDataset } from './test-resources.js';

type TestAddRequest = TestRequest<'test.add'>;

/** Most case ids a warning lists. */
const LISTED_CASE_LIMIT = 5;

/** An empty CSV cell is an empty string, which says nothing to compare with either. */
const hasExpected = ({ expected, story }: TestCase): boolean =>
  [{ expected }, ...(story?.turns ?? [])].some(
    (part) => part.expected !== undefined && part.expected !== '',
  );

/**
 * Refuses a check that could not pass for any case, because every case lacks the expected value it
 * compares with, and warns when only some cases lack one. A test without cases gets them later.
 */
const checkExpectedValues = Effect.fn('checkExpectedValues')(function* (
  cases: readonly TestCase[],
  check: TestCheck,
  imported: boolean,
): Effect.fn.Return<CliWarning[], LocalError> {
  const missing = cases.flatMap((testCase) => (hasExpected(testCase) ? [] : [testCase.id]));

  if (missing.length === 0) return [];

  if (missing.length === cases.length) {
    return yield* new LocalError(
      'project_invalid',
      `${check} compares the output with the expected value, and no case has one.`,
      {
        path: '/check',
        hint: `${imported ? 'Name the source that holds it with --map expected=<source>' : 'Add `expected` to the cases'}, or leave out the check.`,
        details: { case_count: cases.length },
      },
    );
  }

  const listed = missing.slice(0, LISTED_CASE_LIMIT).join(', ');
  const omitted = missing.length - LISTED_CASE_LIMIT;

  return [
    {
      code: 'expected_value_missing',
      message: `${missing.length} of ${cases.length} cases have no expected value for ${check} to compare with: ${listed}${omitted > 0 ? `, and ${omitted} more` : ''}.`,
    },
  ];
});

/** A missing metric with the id of a check is one that `--check` would add. */
const suggestCheck = (error: LocalError, metricId: string): LocalError =>
  parseWithSchema(testCheckSchema, metricId).ok
    ? new LocalError(error.code, error.message, {
        path: error.path,
        details: error.details,
        hint: `${error.hint} Or pass --check ${metricId}, which creates it.`,
      })
    : error;

/** Confirms that everything the new test points to exists. */
const assertReferences = Effect.fn('assertReferences')(function* (
  project: ProjectResources,
  { check, test }: TestAddRequest,
) {
  yield* assertNewId('test', project.tests, test.id, {
    hint: `Run \`attest test edit ${test.id}\` to change an existing test.`,
    path: '/test/id',
  });
  yield* findResource('agent', project.agents, test.agent_id, '/test/agent_id');

  for (const [index, { metric_id }] of test.metrics.entries()) {
    // The check adds its own metric.
    if (metric_id === check) continue;
    yield* findResource(
      'metric',
      project.metrics,
      metric_id,
      `/test/metrics/${index}/metric_id`,
    ).pipe(Effect.mapError((error) => suggestCheck(error, metric_id)));
  }

  for (const [index, { dataset_id }] of test.datasets.entries())
    yield* findDataset(project, dataset_id, `/test/datasets/${index}/dataset_id`);
});

/** Adds a test with the cases and the metric that the same request brings. */
const buildTestAdd = Effect.fn('buildTestAdd')(function* (
  project: ProjectResources,
  request: TestAddRequest,
  options: TestMutationCommandOptions,
) {
  yield* assertReferences(project, request);

  const { case_import: caseImport, check } = request;

  const { metrics, test } =
    check === undefined
      ? { metrics: project.metrics, test: request.test }
      : yield* attachCheck(project.metrics, request.test, check);

  const imported =
    caseImport === undefined
      ? undefined
      : yield* runTabularImportAdapter({
          existingCases: test.cases,
          importOptions: caseImport.options,
          readImportStdin: options.readImportStdin,
          requestPaths: { options: '/case_import/options', source: '/case_import/source' },
          source: caseImport.source,
          workingDirectory: options.workingDirectory,
        });

  const cases = imported?.cases ?? test.cases;

  const expectedWarnings =
    check === undefined
      ? []
      : yield* checkExpectedValues(
          [...cases, ...(yield* attachmentCases(project, test))],
          check,
          imported !== undefined,
        );

  return {
    candidate: { ...project, metrics, tests: [...project.tests, { ...test, cases }] },
    importResult: imported,
    resource: { id: test.id, type: 'test' as const },
    warnings: [
      ...(imported === undefined ? [] : importWarnings(imported, 'test')),
      ...expectedWarnings,
    ],
  } satisfies MutationBuildResult;
});

export { buildTestAdd };
