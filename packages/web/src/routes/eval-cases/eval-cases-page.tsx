import { useId, useState } from 'react';
import { getRouteApi, Link } from '@tanstack/react-router';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useDashboardSource } from '../../api/api-client-context.js';
import { useLiveProjectOverview } from '../../api/live-updates.js';
import { caseWindowQueryOptions } from '../../api/queries/cases.js';
import { useRemainingPages } from '../../api/queries/remaining-pages.js';
import { EmptyState } from '../../components/empty/empty-state.js';
import { ReadError } from '../../components/errors/read-error.js';
import { MoreRows, ROW_STEP } from '../../components/more-rows.js';
import { formatCount, shortRunId } from '../../lib/format.js';
import { NoEvalRuns } from '../eval/no-eval-runs.js';
import { EvalHead } from '../eval/eval-head.js';
import {
  CASE_FILTERS,
  caseStanding,
  matchesFilter,
  verdictRunIndex,
  type CaseFilter,
} from './case-standing.js';
import { CaseWindowTable, type CaseRow } from './case-window-table.js';
import '../../styles/compact/pages.css';
import '../../styles/compact/runs.css';
import '../../styles/compact/cases.css';

const route = getRouteApi('/projects/$projectKey/evals/$suiteName/cases');

const FILTER_LABELS = {
  all: 'All',
  failing: 'Failing',
  flaky: 'Flaky',
} as const satisfies Record<CaseFilter, string>;

/**
 * One eval's Test cases tab: every case it has recorded, with its results in the eval's newest ten
 * runs. Search and the All / Failing / Flaky chips filter on the client, so either one reads the
 * pages that are not loaded yet. Case names, tags and definitions are not stored with runs, so
 * rows show case ids.
 */
const EvalCasesPage = () => {
  const { projectKey, suiteName } = route.useParams();
  const { q, filter } = route.useSearch();
  const navigate = route.useNavigate();
  const source = useDashboardSource();
  const searchId = useId();

  useLiveProjectOverview(source, projectKey);

  const cases = useInfiniteQuery(caseWindowQueryOptions(source, projectKey, suiteName));
  const [limit, setLimit] = useState(ROW_STEP);
  const query = q?.trim().toLowerCase() ?? '';
  const filtering = query !== '' || filter !== 'all';
  const loaded = cases.data?.pages.reduce((sum, page) => sum + page.items.length, 0) ?? 0;

  useRemainingPages(cases, filtering || loaded < limit);

  const setSearch = (next: { q?: string | undefined; filter?: CaseFilter }) =>
    void navigate({ search: (previous) => ({ ...previous, ...next }), replace: true });

  const body = () => {
    if (cases.data === undefined)
      return cases.error === null ? (
        <p className="attest-loading" role="status">
          Loading cases of {suiteName}...
        </p>
      ) : (
        <ReadError
          title="Could not load the cases"
          error={cases.error}
          onRetry={() => void cases.refetch()}
          back={
            <Link to="/projects/$projectKey" params={{ projectKey }}>
              See the evals of this project
            </Link>
          }
        />
      );

    // The cursor pins the window it started with, so every page carries the same runs.
    const runs = cases.data.pages[0]?.runs ?? [];

    const all: CaseRow[] = cases.data.pages
      .flatMap((page) => page.items)
      .map((item, index) => ({
        position: index + 1,
        caseId: item.caseId,
        cells: item.cells,
        standing: caseStanding(runs, item.cells),
      }));

    if (runs.length === 0) return <NoEvalRuns projectKey={projectKey} suiteName={suiteName} />;

    if (all.length === 0)
      return (
        <EmptyState
          title="No cases yet"
          description={`A case shows up here once a run of ${suiteName} records it.`}
          command={source.kind === 'local' ? `attest eval run ${suiteName}` : undefined}
        />
      );

    const rows = all.filter(
      (row) => matchesFilter(row.standing, filter) && row.caseId.toLowerCase().includes(query),
    );

    const verdictRun = runs[verdictRunIndex(runs)];

    // Until every page is loaded, All and Failing come from the run that decides verdicts. No run
    // knows how many cases are flaky, so that chip has no number yet.
    const counts = (
      cases.hasNextPage
        ? {
            all: verdictRun?.counts.recorded,
            failing: verdictRun && verdictRun.counts.failed + verdictRun.counts.errored,
            flaky: undefined,
          }
        : {
            all: all.length,
            failing: all.filter((row) => row.standing.failing).length,
            flaky: all.filter((row) => row.standing.flaky).length,
          }
    ) satisfies Record<CaseFilter, number | undefined>;

    const titles = {
      all: undefined,
      failing:
        verdictRun === undefined
          ? undefined
          : `Failed or errored in run ${shortRunId(verdictRun.runId)}, the newest run with every result`,
      flaky: `The result changed and changed back on the next run, in these ${formatCount(runs.length, 'run')}`,
    } satisfies Record<CaseFilter, string | undefined>;

    // Failing needs a completed run to read verdicts from; without one the chip is left out.
    const chips = CASE_FILTERS.filter((key) => key !== 'failing' || verdictRun !== undefined);

    const removals = [
      ...(query === ''
        ? []
        : [{ label: `"${q?.trim()}"`, remove: () => setSearch({ q: undefined }) }]),
      ...(filter === 'all'
        ? []
        : [{ label: FILTER_LABELS[filter], remove: () => setSearch({ filter: 'all' }) }]),
    ];

    return (
      <>
        <div className="attest-toolbar">
          <label className="attest-sr-only" htmlFor={searchId}>
            Search cases by id
          </label>
          <input
            id={searchId}
            className="attest-search"
            type="search"
            placeholder="Search case ids"
            autoComplete="off"
            value={q ?? ''}
            onChange={(event) =>
              setSearch({ q: event.target.value === '' ? undefined : event.target.value })
            }
          />
          {runs.length > 0 && (
            <div className="attest-chips" role="group" aria-label="Show cases">
              {chips.map((key) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={filter === key}
                  title={titles[key]}
                  data-hot={key === 'failing' && (counts.failing ?? 0) > 0 ? 'true' : undefined}
                  onClick={() => setSearch({ filter: key })}
                >
                  {FILTER_LABELS[key]}
                  {counts[key] !== undefined && <span>{counts[key]}</span>}
                </button>
              ))}
            </div>
          )}
        </div>
        <section className="attest-card" aria-label={`Test cases in ${suiteName}`}>
          <CaseWindowTable
            projectKey={projectKey}
            suiteName={suiteName}
            runs={runs}
            rows={rows.slice(0, limit)}
            empty={
              <div className="attest-nores" role="status">
                <span>{cases.hasNextPage ? 'No match so far' : 'No cases match'}</span>
                {removals.map((removal) => (
                  <button
                    key={removal.label}
                    type="button"
                    className="attest-chip-x"
                    aria-label={`Remove ${removal.label}`}
                    onClick={removal.remove}
                  >
                    {removal.label}
                    <span aria-hidden="true">&times;</span>
                  </button>
                ))}
                {removals.length > 1 && (
                  <button
                    type="button"
                    className="attest-link-btn"
                    onClick={() => setSearch({ q: undefined, filter: 'all' })}
                  >
                    Clear all
                  </button>
                )}
              </div>
            }
          />
          {(cases.hasNextPage || rows.length > limit) && (
            <div className="attest-card-foot">
              <MoreRows
                read={cases}
                matching={rows.length}
                limit={limit}
                loaded={all.length}
                total={counts.all}
                filtering={filtering}
                onMore={() => setLimit(limit + ROW_STEP)}
              />
            </div>
          )}
        </section>
      </>
    );
  };

  return (
    <>
      <EvalHead projectKey={projectKey} suiteName={suiteName} tab="cases" />
      {body()}
    </>
  );
};

export { EvalCasesPage };
