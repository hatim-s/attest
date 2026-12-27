import {
  EVAL_RUN_SCHEMA_ID,
  evalRunSchema,
  parseWithSchema,
  type CaseDetail,
  type TestCase,
} from '@attest/contracts';
import type { CaseRecord, RunRecord } from '@attest/core';
import * as Schema from 'effect/Schema';

import type { LoadedProject } from '../../project/project-loader/index.js';

/** Finds the authored case, only when the file that holds it is byte for byte what the run used. */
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

/**
 * Reads what the case expected. A run stores no `expected`, so it comes from the project, and only
 * when the content hashes prove the case has not changed since the run.
 */
const storedExpectation = (
  project: LoadedProject,
  run: RunRecord,
  record: CaseRecord,
): Pick<CaseDetail, 'expected' | 'expected_state'> => {
  const authored = unchangedCase(project, run, record);

  if (authored === undefined) return { expected_state: 'unconfirmed' };

  // A story record holds its last turn, and each edit has its own expected value.
  const lastTurn = record.diagnostics.storyTurns?.at(-1)?.turn_id;
  const edit = authored.story?.edits.find(({ id }) => id === lastTurn);
  const expected = edit === undefined ? authored.expected : edit.expected;

  return expected === undefined
    ? { expected_state: 'none' }
    : { expected_state: 'confirmed', expected };
};

export { storedExpectation };
