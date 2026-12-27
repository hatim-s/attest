import {
  EVAL_RUN_SCHEMA_ID,
  parseWithSchema,
  resourceIdSchema,
  stripStruct,
  type StoredRun,
} from '@attest/contracts';
import type { RunRecord } from '@attest/core';
import * as Schema from 'effect/Schema';

const selectedTestsSchema = Schema.fromJsonString(
  stripStruct({
    snapshot: stripStruct({ selected_test_ids: Schema.Array(resourceIdSchema) }),
  }),
);

/** Reads only the test ids of the stored config, because a list does this for every run. */
const selectedTestIds = ({ configJson, schemaId }: RunRecord): readonly string[] | undefined => {
  if (schemaId !== EVAL_RUN_SCHEMA_ID) return undefined;
  const config = parseWithSchema(selectedTestsSchema, configJson);

  return config.ok ? config.value.snapshot.selected_test_ids : undefined;
};

/** Projects a run record onto its public fields. The config document and labels stay in the store. */
const toStoredRun = (run: RunRecord): StoredRun => ({
  run_id: run.id,
  status: run.status,
  reason: run.status === 'running' ? undefined : run.reason,
  created_at: run.createdAt,
  finished_at: run.finishedAt,
  snapshot_hash: run.configHash,
  git_sha: run.gitSha,
  git_branch: run.gitBranch,
  agent_ids: run.labels?.agent_ids
    ?.split(',')
    .map((id) => id.trim())
    .filter(Boolean),
  test_ids: selectedTestIds(run),
  first_turn_only: run.labels?.first_turn_only === 'true' ? true : undefined,
  summary: run.summary && {
    total_cases: run.summary.totalCases,
    passed_cases: run.summary.passedCases,
    failed_cases: run.summary.failedCases,
    error_cases: run.summary.errorCases,
    metric_error_count: run.summary.metricErrorCount,
  },
});

export { toStoredRun };
