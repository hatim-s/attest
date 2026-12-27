import type { ReactNode } from 'react';
import type { EvalSlice, RunRecord } from '@attest/core/records';
import { EmptyState } from '../../components/empty/empty-state.js';
import { RunLifecycle } from '../../components/marks/run-lifecycle.js';
import { shortRunId } from '../../lib/format.js';
import { CancelRun } from '../eval-run/cancel-run.js';
import { shownLifecycle } from '../eval-run/run-verdict.js';

type RunPageHeadingProps = {
  projectKey: string;
  run: RunRecord;
  /** Every eval in the run; undefined while they load. */
  evals: readonly EvalSlice[] | undefined;
  children: ReactNode;
};

/** Shares the run identity and actions while each route supplies its own metadata. */
const RunPageHeading = ({ projectKey, run, evals, children }: RunPageHeadingProps) => {
  const lifecycle = shownLifecycle(run.status, evals);

  return (
    <div className="attest-page-head">
      <div className="attest-page-title">
        <h1 className="attest-run-title">
          <span className="attest-mono" title={run.id}>
            Run {shortRunId(run.id)}
          </span>
          {lifecycle !== null && <RunLifecycle status={lifecycle} />}
        </h1>
        {children}
      </div>
      <div className="attest-page-end">
        <CancelRun
          key={`${projectKey}/${run.id}`}
          projectKey={projectKey}
          run={run}
          evalCount={evals?.length ?? 1}
        />
      </div>
    </div>
  );
};

/** Displays the initial run read on both detail routes. */
const RunPagePending = ({ runId, error }: { runId: string; error: Error | null }) =>
  error === null ? (
    <p className="attest-loading" role="status">
      Loading run {shortRunId(runId)}...
    </p>
  ) : (
    <EmptyState title="Could not load this run" description={error.message} />
  );

export { RunPageHeading, RunPagePending };
