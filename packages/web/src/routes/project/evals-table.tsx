import { Link } from '@tanstack/react-router';
import type { EvalPage, EvalSlice, EvalSummary } from '@tasdiq/core/records';
import { StatusMark, type StatusTone } from '../../components/marks/status-mark.js';
import { formatPercent, formatStarted, shortRunId } from '../../lib/format.js';
import { runCounts } from '../eval-run/run-verdict.js';
import { ROW_LINK, rowLinkProps } from '../../lib/row-link.js';

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

type LatestPhrase = { text: string; tone: StatusTone | 'none' };

/**
 * A finished slice in a few words. A complete slice reports its failures and errors, whatever
 * happened to other evals in the same run. Any other finished slice reports its lifecycle.
 */
const latestPhrase = (latest: EvalSlice): LatestPhrase => {
  if (latest.state === 'complete') {
    const counts = runCounts(latest);

    return counts.length === 0
      ? { text: 'All passed', tone: 'passing' }
      : { text: counts.map((part) => part.text).join(', '), tone: 'failing' };
  }

  if (latest.runStatus === 'failed') return { text: 'Run failed', tone: 'run-failed' };

  if (latest.runStatus === 'cancelled') return { text: 'Cancelled', tone: 'stopped' };

  return { text: 'Not every case ran', tone: 'none' };
};

/**
 * The latest run's result. While it executes, the last finished one stays next to it: a run in
 * progress says nothing yet about whether the eval passes.
 */
const LatestResult = ({
  latest,
  latestTerminal,
}: Pick<EvalSummary, 'latest' | 'latestTerminal'>) => {
  const running = latest.state === 'running';
  const finished = running ? latestTerminal : latest;
  const phrase = finished === null ? null : latestPhrase(finished);

  return (
    <>
      {running && (
        <span className="tasdiq-status" data-tone="running">
          <StatusMark tone="running" />
          {phrase === null ? 'Running' : 'Running.'}
        </span>
      )}{' '}
      {phrase !== null && (
        <span className="tasdiq-status" data-tone={phrase.tone}>
          {!running && phrase.tone !== 'none' && <StatusMark tone={phrase.tone} />}
          {running ? `Last finished: ${lowerFirst(phrase.text)}` : phrase.text}
        </span>
      )}
    </>
  );
};

/**
 * One row per eval with a recorded run. Pass rate is from the newest complete slice, which the
 * cell names when it is not the latest run; an eval with only partial slices shows none. Rows open
 * the eval's Runs tab.
 */
const EvalsTable = ({ projectKey, evals }: { projectKey: string; evals: EvalPage }) => (
  <section className="tasdiq-card" aria-label="Evals">
    <table className="tasdiq-table">
      <thead>
        <tr>
          <th scope="col">Eval</th>
          <th scope="col">Latest run</th>
          <th scope="col" className="tasdiq-num">
            Pass rate
          </th>
          <th scope="col" className="tasdiq-hide-narrow">
            Started
          </th>
        </tr>
      </thead>
      <tbody>
        {evals.items.map(({ suiteName, latest, latestTerminal, latestComplete }) => (
          <tr key={suiteName} {...rowLinkProps}>
            <td>
              <Link
                {...ROW_LINK}
                className="tasdiq-rowlink"
                to="/projects/$projectKey/evals/$suiteName/runs"
                params={{ projectKey, suiteName }}
              >
                {suiteName}
              </Link>
            </td>
            <td className="tasdiq-latest">
              <LatestResult latest={latest} latestTerminal={latestTerminal} />
            </td>
            <td className="tasdiq-num">
              {latestComplete?.state === 'complete' && (
                <>
                  {latestComplete.runId !== (latestTerminal ?? latest).runId && (
                    <span className="tasdiq-dim">in {shortRunId(latestComplete.runId)} </span>
                  )}
                  {formatPercent(latestComplete.passRate)}
                </>
              )}
            </td>
            <td className="tasdiq-nw tasdiq-dim tasdiq-hide-narrow">
              {formatStarted(latest.createdAt)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    {evals.nextCursor !== undefined && (
      <p className="tasdiq-panel-note">Showing the first {evals.items.length} evals.</p>
    )}
  </section>
);

export { EvalsTable };
