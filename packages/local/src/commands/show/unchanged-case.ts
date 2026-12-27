import {
  EVAL_RUN_SCHEMA_ID,
  evalRunSchema,
  parseWithSchema,
  type JsonValue,
  type TestCase,
} from '@attest/contracts';
import type { CaseRecord, RunRecord } from '@attest/core';
import * as Schema from 'effect/Schema';

import type { LoadedProject } from '../../project/project-loader/index.js';

/**
 * Finds the authored case, only when the content hashes prove its file has not changed since the
 * run. A run stores no `expected`, so this is the only safe place to read one from.
 */
const unchangedCase = (
  project: LoadedProject,
  run: RunRecord,
  record: CaseRecord,
): TestCase | undefined => {
  if (run.schemaId !== EVAL_RUN_SCHEMA_ID) return undefined;
  const parsed = parseWithSchema(Schema.fromJsonString(evalRunSchema), run.configJson);

  if (!parsed.ok) return undefined;
  const { resource_hashes, selected_cases } = parsed.value.snapshot;

  const source = selected_cases.find(
    ({ test_id, case_id }) => test_id === record.suiteName && case_id === record.caseId,
  )?.source;

  if (source === undefined) return undefined;

  if (source.kind === 'direct') {
    const used = resource_hashes.tests.find(({ id }) => id === record.suiteName);

    if (used?.content_hash !== project.contentHashes.tests[record.suiteName]) return undefined;

    return project.tests
      .find(({ id }) => id === record.suiteName)
      ?.cases.find(({ id }) => id === record.caseId);
  }

  const used = resource_hashes.datasets.find(({ id }) => id === source.dataset_id);

  if (used?.data_content_hash !== project.contentHashes.datasets[source.dataset_id]?.data)
    return undefined;

  return project.datasets
    .find(({ metadata }) => metadata.id === source.dataset_id)
    ?.cases.find(({ id }) => id === record.caseId);
};

/** Reads the expected value of one turn; a case without a story has only turn 0. */
const expectedAtTurn = (authored: TestCase, turnIndex: number): JsonValue | undefined =>
  turnIndex === 0 ? authored.expected : authored.story?.turns[turnIndex - 1]?.expected;

export { expectedAtTurn, unchangedCase };
