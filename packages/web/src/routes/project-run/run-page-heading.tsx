import type { ReactNode } from 'react';
import type { RunRecord } from '@attest/core/records';
import { EmptyState } from '../../components/empty/empty-state.js';
import { RunLifecycle } from '../../components/marks/run-lifecycle.js';
import { shortRunId } from '../../lib/format.js';
import { CancelRun } from '../eval-run/cancel-run.js';

type RunPageHeadingProps = {
  projectKey: string;
  run: RunRecord;
  evalCount: number;
  children: ReactNode;
};

/** Shares the run identity and actions while each route supplies its own metadata. */
const RunPageHeading = ({ projectKey, run, evalCount, children }: RunPageHeadingProps) => (
  <div className="attest-page-head">
    <div className="attest-page-title">
      <h1 className="attest-run-title">
        <span className="attest-mono" title={run.id}>
          Run {shortRunId(run.id)}
        </span>
        <RunLifecycle status={run.status} />
      </h1>
      {children}
    </div>
    <div className="attest-page-end">
      <CancelRun
        key={`${projectKey}/${run.id}`}
        projectKey={projectKey}
        run={run}
        evalCount={evalCount}
      />
    </div>
  </div>
);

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
