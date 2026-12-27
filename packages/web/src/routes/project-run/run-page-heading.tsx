import type { ReactNode } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import type { EvalSlice, RunRecord } from '@tasdiq/core/records';
import { ReadError } from '../../components/errors/read-error.js';
import { RunLifecycle } from '../../components/marks/run-lifecycle.js';
import { shortRunId } from '../../lib/format.js';
import { CancelRun } from '../eval-run/cancel-run.js';
import { shownLifecycle } from '../eval-run/run-verdict.js';

type RunPageHeadingProps = {
  projectKey: string;
  run: RunRecord;
  /** The evals whose results the page shows; undefined while they load. */
  shown: readonly EvalSlice[] | undefined;
  /** How many evals the run has. Cancelling stops all of them. */
  evalCount: number;
  children: ReactNode;
};

/** Shares the run identity and actions while each route supplies its own metadata. */
const RunPageHeading = ({ projectKey, run, shown, evalCount, children }: RunPageHeadingProps) => {
  const lifecycle = shownLifecycle(run.status, shown);

  return (
    <div className="tasdiq-page-head">
      <div className="tasdiq-page-title">
        <h1 className="tasdiq-run-title">
          <span className="tasdiq-mono" title={run.id}>
            Run {shortRunId(run.id)}
          </span>
          {lifecycle !== null && <RunLifecycle status={lifecycle} />}
        </h1>
        {children}
      </div>
      <div className="tasdiq-page-end">
        <CancelRun
          key={`${projectKey}/${run.id}`}
          projectKey={projectKey}
          run={run}
          evalCount={evalCount}
        />
      </div>
    </div>
  );
};

/** Displays the initial run read on both detail routes. */
const RunPagePending = ({
  runId,
  run,
  back,
}: {
  runId: string;
  run: Pick<UseQueryResult, 'error' | 'refetch'>;
  /** Where to go when the run does not exist. */
  back: ReactNode;
}) =>
  run.error === null ? (
    <p className="tasdiq-loading" role="status">
      Loading run {shortRunId(runId)}...
    </p>
  ) : (
    <ReadError
      title="Could not load this run"
      error={run.error}
      onRetry={() => void run.refetch()}
      back={back}
    />
  );

export { RunPageHeading, RunPagePending };
