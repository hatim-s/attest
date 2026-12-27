import type { StoredRun } from '@attest/contracts';
import type { RunRecord } from '@attest/core';

/** Projects a run record onto its public fields. The config document and labels stay in the store. */
const toStoredRun = (run: RunRecord): StoredRun => ({
  run_id: run.id,
  status: run.status,
  created_at: run.createdAt,
  finished_at: run.finishedAt,
  snapshot_hash: run.configHash,
  git_sha: run.gitSha,
  git_branch: run.gitBranch,
  agent_ids: run.labels?.agent_ids
    ?.split(',')
    .map((id) => id.trim())
    .filter(Boolean),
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
