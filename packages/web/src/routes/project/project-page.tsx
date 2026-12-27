import { getRouteApi } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import type { EvalSummary } from '@tasdiq/core/records';
import { useDashboardSource } from '../../api/api-client-context.js';
import { useLiveProjectOverview } from '../../api/live-updates.js';
import { evalsQueryOptions } from '../../api/queries/evals.js';
import { overviewsQueryOptions } from '../../api/queries/projects.js';
import { ReadError } from '../../components/errors/read-error.js';
import { formatCount } from '../../lib/format.js';
import { NewRunButton } from '../new-run/new-run-button.js';
import { ActivityPanel } from './activity-panel.js';
import { EvalsTable } from './evals-table.js';
import { FirstSteps } from './first-steps.js';
import { PassRatePanel } from './pass-rate-panel.js';
import {
  PROJECT_RANGES,
  RANGE_NAMES,
  projectWindow,
  rangeLabel,
  lastDay,
} from './project-range.js';
import '../../styles/compact/pages.css';

const route = getRouteApi('/projects/$projectKey/');

/**
 * The chart shows the eval in the URL. Without one it opens on a failing eval, because that is the
 * one somebody comes to look at, and on an eval that ran in the period where there is one.
 */
const chartedEval = (
  evals: readonly EvalSummary[],
  requested: string | undefined,
  since: string,
): string | undefined => {
  const recent = evals.filter(
    (evaluation) => Date.parse(evaluation.latest.createdAt) >= Date.parse(since),
  );

  const isFailing = (evaluation: EvalSummary) => evaluation.failing === true;

  return (
    evals.find((evaluation) => evaluation.suiteName === requested) ??
    recent.find(isFailing) ??
    recent[0] ??
    evals.find(isFailing) ??
    evals[0]
  )?.suiteName;
};

/**
 * One project: how each eval stands, then how they are trending over the chosen period. Every read
 * here is a precomputed summary; no case rows are fetched.
 */
const ProjectPage = () => {
  const { projectKey } = route.useParams();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const source = useDashboardSource();
  const overview = useLiveProjectOverview(source, projectKey);
  const running = (overview.data?.runningRunCount ?? 0) > 0;
  const evals = useQuery(evalsQueryOptions(source, projectKey, running));

  const project = useQuery(overviewsQueryOptions(source)).data?.items.find(
    (entry) => entry.project.key === projectKey,
  )?.project;

  const window = projectWindow(search.range, lastDay(source.client));
  const rangeName = RANGE_NAMES[search.range];
  const items = evals.data?.items ?? [];
  const charted = chartedEval(items, search.eval, window.from);

  return (
    <>
      <div className="tasdiq-page-head">
        <div className="tasdiq-page-title">
          <h1>{project?.name ?? projectKey}</h1>
          {(project?.root !== undefined || running) && (
            <p className="tasdiq-sub">
              {project?.root !== undefined && <code>{project.root}</code>}
              {project?.root !== undefined && running && ' '}
              {running &&
                overview.data !== undefined &&
                `${formatCount(overview.data.runningRunCount, 'run')}${overview.data.runningRunCountTruncated ? '+' : ''} in progress`}
            </p>
          )}
        </div>
        <div className="tasdiq-page-end">
          <NewRunButton projectKey={projectKey} />
        </div>
      </div>
      {evals.data === undefined ? (
        evals.error === null ? (
          <p className="tasdiq-loading" role="status">
            Loading evals...
          </p>
        ) : (
          <ReadError
            title="Could not load evals"
            error={evals.error}
            onRetry={() => void evals.refetch()}
          />
        )
      ) : charted === undefined ? (
        <FirstSteps projectKey={projectKey} />
      ) : (
        <>
          <h2 className="tasdiq-sec-h">Evals</h2>
          <EvalsTable projectKey={projectKey} evals={evals.data} />
          <div className="tasdiq-sec-row">
            <h2 className="tasdiq-sec-h">Trends</h2>
            <div className="tasdiq-range">
              <span className="tasdiq-dim">{rangeLabel(window)}</span>
              <div className="tasdiq-seg" role="group" aria-label="Period">
                {PROJECT_RANGES.map((range) => (
                  <button
                    type="button"
                    key={range}
                    aria-pressed={search.range === range}
                    onClick={() =>
                      void navigate({
                        search: (previous) => ({ ...previous, range }),
                        resetScroll: false,
                      })
                    }
                  >
                    {RANGE_NAMES[range]}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="tasdiq-pcharts">
            <PassRatePanel
              source={source}
              projectKey={projectKey}
              evals={items}
              selected={charted}
              onSelect={(suiteName) =>
                void navigate({
                  search: (previous) => ({ ...previous, eval: suiteName }),
                  replace: true,
                  resetScroll: false,
                })
              }
              since={window.from}
              rangeName={rangeName}
            />
            <ActivityPanel
              source={source}
              projectKey={projectKey}
              window={window}
              rangeName={rangeName}
            />
          </div>
        </>
      )}
    </>
  );
};

export { ProjectPage };
