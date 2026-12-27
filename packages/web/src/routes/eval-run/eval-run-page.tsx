import { useRef } from 'react';
import { getRouteApi, Link } from '@tanstack/react-router';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { RunRecord } from '@attest/core/records';
import { useDashboardSource } from '../../api/api-client-context.js';
import { useLiveProjectOverview } from '../../api/live-updates.js';
import { evalSlicesQueryOptions } from '../../api/queries/evals.js';
import {
  caseSummariesQueryOptions,
  runQueryOptions,
  runSuitesQueryOptions,
} from '../../api/queries/runs.js';
import { EmptyState } from '../../components/empty/empty-state.js';
import { ReadError } from '../../components/errors/read-error.js';
import { formatDuration, formatStarted, shortRunId, shortSha } from '../../lib/format.js';
import { RunPageHeading, RunPagePending } from '../project-run/run-page-heading.js';
import { CompareRuns } from './compare-runs.js';
import { FailedCases } from './failed-cases.js';
import { RunCases } from './run-cases.js';
import { RunSummary } from './run-summary.js';
import { runChange } from './run-verdict.js';
import '../../styles/compact/pages.css';
import '../../styles/compact/runs.css';

const route = getRouteApi('/projects/$projectKey/evals/$suiteName/runs/$runId');

/** Earlier slices read for the change line and the comparison choices. */
const EARLIER_LIMIT = 100;

/** Start, duration and branch; the commit sits in the branch's tooltip. */
const RunMeta = ({ run }: { run: RunRecord }) => {
  const took =
    run.status === 'running'
      ? `running for ${formatDuration(Date.now() - Date.parse(run.createdAt))}`
      : `took ${formatDuration(Date.parse(run.finishedAt) - Date.parse(run.createdAt))}`;

  const branch = run.gitBranch ?? (run.gitSha === undefined ? undefined : shortSha(run.gitSha));

  return (
    <p className="attest-sub attest-meta">
      <span>
        {formatStarted(run.createdAt)}, {took}
      </span>
      {branch !== undefined && (
        <span title={run.gitSha === undefined ? undefined : `Commit ${run.gitSha}`}>
          <code>{branch}</code>
        </span>
      )}
    </p>
  );
};

/**
 * One run of one eval: what failed and why, a comparison on request, then every case. The run's
 * own reads poll every 2 s while it executes; nothing here reads full case records up front.
 */
const EvalRunPage = () => {
  const { projectKey, suiteName, runId } = route.useParams();
  const { q, compare } = route.useSearch();
  const comparison = useRef<HTMLDetailsElement>(null);
  const navigate = route.useNavigate();
  const source = useDashboardSource();

  useLiveProjectOverview(source, projectKey);

  const run = useQuery(runQueryOptions(source, projectKey, runId));
  const running = run.data?.status === 'running';
  const suites = useQuery(runSuitesQueryOptions(source, projectKey, runId, running));

  const cases = useInfiniteQuery(
    caseSummariesQueryOptions(source, projectKey, { runId, suiteName }, running),
  );

  const earlier = useQuery({
    ...evalSlicesQueryOptions(source, projectKey, suiteName, {
      until: run.data?.createdAt,
      limit: EARLIER_LIMIT,
    }),
    enabled: run.data !== undefined,
  });

  const back = (
    <Link
      to="/projects/$projectKey/evals/$suiteName/runs"
      params={{ projectKey, suiteName }}
      search={{ x: 'run' }}
    >
      See the runs of {suiteName}
    </Link>
  );

  if (run.data === undefined) return <RunPagePending runId={runId} run={run} back={back} />;

  const slice = suites.data?.suites.find((item) => item.suiteName === suiteName);
  const rows = cases.data?.pages.flatMap((page) => page.items) ?? [];
  const finished = earlier.data?.items.filter((item) => item.state !== 'running') ?? [];

  const change =
    slice === undefined || earlier.data === undefined ? null : runChange(slice, earlier.data);

  const previousRunId = change?.kind === 'compared' ? change.previousRunId : undefined;

  const defaultBase =
    previousRunId ?? (finished.find((item) => item.state === 'complete') ?? finished[0])?.runId;

  // A run is never its own base, whatever the address says.
  const base = compare === runId ? undefined : compare;

  const setBase = (next: string | undefined) =>
    navigate({
      search: (previous) => ({ ...previous, compare: next }),
      replace: true,
      resetScroll: false,
    });

  const showComparison = async (baseRunId: string) => {
    await setBase(baseRunId);
    comparison.current?.querySelector('summary')?.focus({ preventScroll: true });
    comparison.current?.scrollIntoView({ block: 'start' });
  };

  const positions = new Map(rows.map((summary, index) => [summary.caseId, index + 1]));

  return (
    <>
      <RunPageHeading
        projectKey={projectKey}
        run={run.data}
        shown={slice === undefined ? suites.data?.suites : [slice]}
        evalCount={suites.data?.suites.length ?? 1}
      >
        <RunMeta run={run.data} />
      </RunPageHeading>
      {suites.error !== null && suites.data === undefined && (
        <ReadError
          title="Could not load this run's results"
          error={suites.error}
          onRetry={() => void suites.refetch()}
          back={back}
        />
      )}
      {suites.data !== undefined && slice === undefined && (
        <EmptyState
          title={`No results for ${suiteName}`}
          description={
            running
              ? `Run ${shortRunId(runId)} has not recorded a case of ${suiteName} yet.`
              : `Run ${shortRunId(runId)} did not run ${suiteName}.`
          }
        >
          <Link to="/projects/$projectKey/runs/$runId" params={{ projectKey, runId }}>
            See the evals in this run
          </Link>
        </EmptyState>
      )}
      {slice !== undefined && (
        <>
          <RunSummary
            projectKey={projectKey}
            slice={slice}
            change={change}
            cases={rows}
            onCompare={(baseRunId) => void showComparison(baseRunId)}
          />
          <FailedCases
            key={`failed:${runId}`}
            projectKey={projectKey}
            slice={slice}
            read={cases}
            rows={rows}
            positions={positions}
            baseRunId={previousRunId}
          />
          {defaultBase !== undefined && (
            <CompareRuns
              projectKey={projectKey}
              suiteName={suiteName}
              runId={runId}
              earlier={finished}
              base={base}
              defaultBase={defaultBase}
              onBase={(next) => void setBase(next)}
              panel={comparison}
            />
          )}
          <RunCases
            key={`cases:${runId}`}
            projectKey={projectKey}
            slice={slice}
            read={cases}
            rows={rows}
            positions={positions}
            search={q}
            onSearch={(next) =>
              void navigate({ search: (previous) => ({ ...previous, q: next }), replace: true })
            }
          />
        </>
      )}
    </>
  );
};

export { EvalRunPage };
