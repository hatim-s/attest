import { isJsonValue } from '@attest/contracts';
import { getRouteApi, Link } from '@tanstack/react-router';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { CaseRecord, CaseSummary } from '@attest/core/records';
import { caseRecordVerdict } from '@attest/core/records';
import { useDashboardSource } from '../../api/api-client-context.js';
import { useLiveProjectOverview } from '../../api/live-updates.js';
import {
  caseRecordQueryOptions,
  caseSummariesQueryOptions,
  runQueryOptions,
  runSuitesQueryOptions,
} from '../../api/queries/runs.js';
import { useRemainingPages } from '../../api/queries/remaining-pages.js';
import { ReadError } from '../../components/errors/read-error.js';
import { RunLifecycle } from '../../components/marks/run-lifecycle.js';
import { StatusMark } from '../../components/marks/status-mark.js';
import { ValueBlock } from '../../components/values/value-block.js';
import { formatDuration, shortRunId } from '../../lib/format.js';
import { didNotPass, VERDICT_TONES, VERDICT_WORDS } from '../../components/marks/verdict-words.js';
import { caseCell } from '@attest/core/analytics';
import { CaseArtifacts } from './case-artifacts.js';
import { CaseExchange } from './case-exchange.js';
import { failedChecks } from './case-checks.js';
import { agentFailure, CaseFailure } from './case-failure.js';
import { CaseSteps } from './case-steps.js';
import { caseWalk } from './case-walk.js';
import { caseExchange } from './exchange.js';
import { quotedTurn, storyTurns } from './story.js';
import { StoryTurns } from './story-turns.js';
import { useWalkKeys } from './use-walk-keys.js';
import '../../styles/compact/pages.css';
import '../../styles/compact/runs.css';
import '../../styles/compact/story.css';

const route = getRouteApi('/projects/$projectKey/evals/$suiteName/runs/$runId/cases/$caseId');

/** Response fields that have their own place on the page, so they are not listed as extras. */
const SHOWN_FIELDS = new Set(['protocol', 'output', 'error', 'artifacts', 'trace']);

/**
 * One recorded case, in the order somebody asks about it: why it did not pass, what went in and
 * what came out, then how the agent got there. A story shows its turns in place of the one exchange.
 */
const CaseEvidence = ({ record }: { record: CaseRecord }) => {
  const extras =
    record.outcome === 'completed'
      ? Object.entries(record.response).flatMap(([key, value]) =>
          SHOWN_FIELDS.has(key) || !isJsonValue(value) ? [] : [[key, value] as const],
        )
      : [];

  const turns = storyTurns(record);
  const exchange = caseExchange(record);
  const { failing, missing } = failedChecks(exchange);

  const trace = record.outcome === 'completed' ? record.trace : undefined;

  // The record keeps the trace, stderr and response of the turn that ran last.
  const lastTurn = turns?.at(-1);

  const ofLastTurn = lastTurn !== undefined && (
    <span className="attest-dim">from turn {quotedTurn(lastTurn)}, the last to run</span>
  );

  // A failed agent's stderr is the evidence, so it is open at the top. Otherwise it is a detail.
  const stderr = agentFailure(record) === undefined ? record.diagnostics.stderrExcerpt : undefined;

  return (
    <>
      <CaseFailure
        record={record}
        checksListed={turns === undefined && failing.length + missing.length > 0}
        errorInTurn={lastTurn !== undefined && lastTurn.ended_by !== 'output'}
      />
      {turns === undefined ? (
        <CaseExchange {...exchange} />
      ) : (
        <StoryTurns record={record} turns={turns} />
      )}
      <section className="attest-ev-sec" aria-labelledby="attest-steps-h">
        <h3 id="attest-steps-h">Steps {trace !== undefined && ofLastTurn}</h3>
        {trace !== undefined ? (
          <CaseSteps trace={trace} />
        ) : (
          <p className="attest-dim">No steps recorded.</p>
        )}
      </section>
      {turns === undefined &&
        record.outcome === 'completed' &&
        (record.response.artifacts?.length ?? 0) > 0 && (
          <CaseArtifacts artifacts={record.response.artifacts ?? []} />
        )}
      {extras.length > 0 && (
        <details className="attest-disc">
          <summary>
            Other response fields <span className="attest-dim">{extras.length}</span> {ofLastTurn}
          </summary>
          <div className="attest-disc-b">
            <ValueBlock title="Fields" value={Object.fromEntries(extras)} />
          </div>
        </details>
      )}
      {stderr !== undefined && stderr.trim() !== '' && (
        <details className="attest-disc">
          <summary>Agent stderr {ofLastTurn}</summary>
          <div className="attest-disc-b">
            <ValueBlock title="What the agent printed" value={stderr} format="log" />
          </div>
        </details>
      )}
      {record.warnings.length > 0 && (
        <details className="attest-disc">
          <summary>
            Warnings <span className="attest-dim">{record.warnings.length}</span> {ofLastTurn}
          </summary>
          <ul className="attest-disc-b attest-arts">
            {record.warnings.map((warning) => (
              <li key={`${warning.path}:${warning.code}`}>
                <code>{warning.path}</code>
                <span>{warning.message}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
};

/**
 * One case in one run. Only this page reads the full case record. Previous, Next, Next failure
 * and `j` / `k` walk the run's loaded case rows in run order.
 */
const RunCasePage = () => {
  const { projectKey, suiteName, runId, caseId } = route.useParams();
  const navigate = route.useNavigate();
  const source = useDashboardSource();

  useLiveProjectOverview(source, projectKey);

  const run = useQuery(runQueryOptions(source, projectKey, runId));
  const running = run.data?.status === 'running';

  const cases = useInfiniteQuery(
    caseSummariesQueryOptions(source, projectKey, { runId, suiteName }, running),
  );

  const record = useQuery(caseRecordQueryOptions(source, projectKey, { runId, suiteName, caseId }));
  const rows = cases.data?.pages.flatMap((page) => page.items) ?? [];
  const walk = caseWalk(rows, caseId);
  const position = rows.findIndex((summary) => summary.caseId === caseId) + 1;
  const suites = useQuery(runSuitesQueryOptions(source, projectKey, runId, running));

  const total = suites.data?.suites.find((slice) => slice.suiteName === suiteName)?.counts.recorded;

  // Next and Next failure can lie on a page that is not loaded yet, and so can this case.
  useRemainingPages(
    cases,
    position === 0 || !rows.slice(position).some((summary) => didNotPass(caseCell(summary))),
  );

  const open = (summary: CaseSummary | undefined) => {
    if (summary !== undefined)
      void navigate({ params: (previous) => ({ ...previous, caseId: summary.caseId }) });
  };

  useWalkKeys(
    () => open(walk.next),
    () => open(walk.previous),
  );

  const pagerLink = (summary: CaseSummary | undefined, label: string, keys?: string) =>
    summary === undefined ? (
      <span className="attest-btn-2" aria-disabled="true">
        {label}
      </span>
    ) : (
      <Link
        className="attest-btn-2"
        to="/projects/$projectKey/evals/$suiteName/runs/$runId/cases/$caseId"
        params={{ projectKey, suiteName, runId, caseId: summary.caseId }}
        aria-keyshortcuts={keys}
        title={summary.caseId}
      >
        {label}
      </Link>
    );

  // A missing case leads back to its run, unless the run is what is missing.
  const back =
    run.data === undefined ? (
      <Link
        to="/projects/$projectKey/evals/$suiteName/runs"
        params={{ projectKey, suiteName }}
        search={{ x: 'run' }}
      >
        See the runs of {suiteName}
      </Link>
    ) : (
      <Link
        to="/projects/$projectKey/evals/$suiteName/runs/$runId"
        params={{ projectKey, suiteName, runId }}
      >
        See the cases of run {shortRunId(runId)}
      </Link>
    );

  const verdict =
    record.data === undefined
      ? undefined
      : caseCell({ outcome: record.data.outcome, verdict: caseRecordVerdict(record.data) });

  return (
    <>
      <div className="attest-page-head">
        <div className="attest-page-title">
          <h1 className="attest-mono-title">{caseId}</h1>
          <p className="attest-sub attest-meta">
            {verdict !== undefined && (
              <span className="attest-status" data-tone={VERDICT_TONES[verdict]}>
                <StatusMark tone={VERDICT_TONES[verdict]} />
                {VERDICT_WORDS[verdict]}
              </span>
            )}
            {record.data !== undefined && <span>{formatDuration(record.data.durationMs)}</span>}
            {position > 0 && (
              <span>
                Case {position}
                {total !== undefined && ` of ${total}`}
              </span>
            )}
            <span>
              in run{' '}
              <Link
                className="attest-mono"
                to="/projects/$projectKey/evals/$suiteName/runs/$runId"
                params={{ projectKey, suiteName, runId }}
                title={runId}
              >
                {shortRunId(runId)}
              </Link>
            </span>
            {record.error === null && (
              <Link
                to="/projects/$projectKey/evals/$suiteName/cases/$caseId"
                params={{ projectKey, suiteName, caseId }}
              >
                History of this case
              </Link>
            )}
            {running && <RunLifecycle status="running" />}
          </p>
        </div>
        <nav className="attest-page-end attest-pager" aria-label="Cases in this run">
          {pagerLink(walk.previous, 'Previous', 'k')}
          {pagerLink(walk.next, 'Next', 'j')}
          {pagerLink(walk.nextFailure, 'Next failure')}
        </nav>
      </div>
      {record.data === undefined ? (
        record.error === null ? (
          <p className="attest-loading" role="status">
            Loading case {caseId}...
          </p>
        ) : (
          <ReadError
            title="Could not load this case"
            error={record.error}
            onRetry={() => void record.refetch()}
            back={back}
          />
        )
      ) : (
        <CaseEvidence key={caseId} record={record.data} />
      )}
    </>
  );
};

export { RunCasePage };
