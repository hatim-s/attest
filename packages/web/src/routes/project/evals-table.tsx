import { Link } from '@tanstack/react-router';
import type { EvalPage, EvalSlice } from '@attest/core/records';
import { StatusMark, type StatusTone } from '../../components/marks/status-mark.js';
import { formatPercent, formatStarted, shortRunId } from '../../lib/format.js';
import { runCounts } from '../eval-run/run-verdict.js';
import { ROW_LINK, rowLinkProps } from '../../lib/row-link.js';

type LatestPhrase = { text: string; tone: StatusTone | 'none' };

/**
 * The latest slice in a few words. A complete slice reports its failures and errors, whatever
 * happened to other evals in the same run. Any other slice reports its lifecycle.
 */
const latestPhrase = (latest: EvalSlice): LatestPhrase => {
  if (latest.state === 'running') return { text: 'Running', tone: 'running' };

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
 * One row per eval with a recorded run. Pass rate is from the newest complete slice, which the
 * cell names when it is not the latest run; an eval with only partial slices shows none. Rows open
 * the eval's Runs tab.
 */
const EvalsTable = ({ projectKey, evals }: { projectKey: string; evals: EvalPage }) => (
  <section className="attest-card" aria-label="Evals">
    <table className="attest-table">
      <thead>
        <tr>
          <th scope="col">Eval</th>
          <th scope="col">Latest run</th>
          <th scope="col" className="attest-num">
            Pass rate
          </th>
          <th scope="col" className="attest-hide-narrow">
            Started
          </th>
        </tr>
      </thead>
      <tbody>
        {evals.items.map(({ suiteName, latest, latestComplete }) => {
          const phrase = latestPhrase(latest);

          return (
            <tr key={suiteName} {...rowLinkProps}>
              <td>
                <Link
                  {...ROW_LINK}
                  className="attest-rowlink"
                  to="/projects/$projectKey/evals/$suiteName/runs"
                  params={{ projectKey, suiteName }}
                >
                  {suiteName}
                </Link>
              </td>
              <td className="attest-nw">
                <span className="attest-status" data-tone={phrase.tone}>
                  {phrase.tone !== 'none' && <StatusMark tone={phrase.tone} />}
                  {phrase.text}
                </span>
              </td>
              <td className="attest-num">
                {latestComplete?.state === 'complete' && (
                  <>
                    {latestComplete.runId !== latest.runId && (
                      <span className="attest-dim">in {shortRunId(latestComplete.runId)} </span>
                    )}
                    {formatPercent(latestComplete.passRate)}
                  </>
                )}
              </td>
              <td className="attest-nw attest-dim attest-hide-narrow">
                {formatStarted(latest.createdAt)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
    {evals.nextCursor !== undefined && (
      <p className="attest-panel-note">Showing the first {evals.items.length} evals.</p>
    )}
  </section>
);

export { EvalsTable };
