import { getRouteApi, Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useDashboardSource } from '../../api/api-client-context.js';
import { useLiveProjectOverview } from '../../api/live-updates.js';
import { runQueryOptions, runSuitesQueryOptions } from '../../api/queries/runs.js';
import { EmptyState } from '../../components/empty/empty-state.js';
import { ReadError } from '../../components/errors/read-error.js';
import { ProportionMeter } from '../../components/meters/proportion-meter.js';
import { formatCount, formatStarted } from '../../lib/format.js';
import { RunPageHeading, RunPagePending } from './run-page-heading.js';
import { runResult } from '../eval-run/run-verdict.js';
import '../../styles/compact/pages.css';
import { ROW_LINK, rowLinkProps } from '../../lib/row-link.js';
import '../../styles/compact/runs.css';

const route = getRouteApi('/projects/$projectKey/runs/$runId');

/**
 * A run that spans several evals, or none recorded yet. Cloud upload responses link here; a run
 * with a single eval never renders this page because the route redirects to that eval's run page.
 */
const ProjectRunPage = () => {
  const { projectKey, runId } = route.useParams();
  const source = useDashboardSource();

  useLiveProjectOverview(source, projectKey);

  const run = useQuery(runQueryOptions(source, projectKey, runId));
  const running = run.data?.status === 'running';
  const suites = useQuery(runSuitesQueryOptions(source, projectKey, runId, running));

  if (run.data === undefined)
    return (
      <RunPagePending
        runId={runId}
        run={run}
        back={
          <Link to="/projects/$projectKey/runs" params={{ projectKey }}>
            See every run of this project
          </Link>
        }
      />
    );

  const evals = suites.data?.suites ?? [];

  return (
    <>
      <RunPageHeading
        projectKey={projectKey}
        run={run.data}
        shown={suites.data?.suites}
        evalCount={evals.length}
      >
        <p className="tasdiq-sub">
          {formatStarted(run.data.createdAt)}
          {evals.length > 0 && `, ${formatCount(evals.length, 'eval')}`}
        </p>
      </RunPageHeading>
      {suites.data === undefined ? (
        suites.error === null ? (
          <p className="tasdiq-loading" role="status">
            Loading the evals in this run...
          </p>
        ) : (
          <ReadError
            title="Could not load this run's evals"
            error={suites.error}
            onRetry={() => void suites.refetch()}
          />
        )
      ) : evals.length === 0 ? (
        <EmptyState
          title="No eval results yet"
          description={
            running
              ? 'Each eval shows up here once the run records its first case.'
              : 'This run finished without recording a case.'
          }
        />
      ) : (
        <section className="tasdiq-card" aria-label="Evals in this run">
          <table className="tasdiq-table">
            <thead>
              <tr>
                <th scope="col">Eval</th>
                <th scope="col">Result</th>
                <th scope="col">Cases</th>
              </tr>
            </thead>
            <tbody>
              {evals.map((slice) => (
                <tr key={slice.suiteName} {...rowLinkProps}>
                  <td>
                    <Link
                      {...ROW_LINK}
                      className="tasdiq-rowlink"
                      to="/projects/$projectKey/evals/$suiteName/runs/$runId"
                      params={{ projectKey, suiteName: slice.suiteName, runId }}
                    >
                      {slice.suiteName}
                    </Link>
                  </td>
                  <td>{runResult(slice)}</td>
                  <td>
                    <ProportionMeter counts={slice.counts} label={slice.suiteName} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
};

export { ProjectRunPage };
