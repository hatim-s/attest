import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { CaseSummary, EvalSlice } from '@attest/core/records';
import { useRemainingPages } from '../../api/queries/remaining-pages.js';
import { StatusMark } from '../../components/marks/status-mark.js';
import { FailureReasonCell } from './failure-reason-cell.js';
import type { RunCaseRead } from './run-case-read.js';
import { ROW_LINK, rowLinkProps } from '../../lib/row-link.js';

/** Failed cases listed before "Show all". Each row reads its own record for the reason. */
const FIRST_FAILED = 20;

type FailedCasesProps = {
  projectKey: string;
  slice: EvalSlice;
  read: RunCaseRead;
  /** The run's loaded case rows, in run order. */
  rows: readonly CaseSummary[];
  /** Position of each case in the run, counted from 1. */
  positions: ReadonlyMap<string, number>;
};

/**
 * The failed and errored cases, each with the reason it did not pass. The heading counts the whole
 * run. When more failed than the first rows show, the rest are read on request.
 */
const FailedCases = ({ projectKey, slice, read, rows, positions }: FailedCasesProps) => {
  const [all, setAll] = useState(false);
  const failed = rows.filter((summary) => summary.verdict !== 'pass');
  const count = slice.counts.failed + slice.counts.errored;
  const limit = all ? count : FIRST_FAILED;

  useRemainingPages(read, failed.length < Math.min(count, limit));

  if (count === 0) return null;

  return (
    <section aria-labelledby="attest-failed-h">
      <h2 className="attest-sec-h" id="attest-failed-h">
        {slice.state === 'running' ? 'Failed so far' : 'Failed'}{' '}
        <span className="attest-dim">{count}</span>
      </h2>
      <ul className="attest-alist">
        {failed.slice(0, all ? undefined : limit).map((summary) => (
          <li key={summary.caseId} {...rowLinkProps}>
            <span className="attest-pos">#{positions.get(summary.caseId)}</span>
            <Link
              {...ROW_LINK}
              className="attest-an"
              to="/projects/$projectKey/evals/$suiteName/runs/$runId/cases/$caseId"
              params={{
                projectKey,
                suiteName: summary.suiteName,
                runId: slice.runId,
                caseId: summary.caseId,
              }}
              title={summary.caseId}
            >
              {summary.caseId}
            </Link>
            <FailureReasonCell
              projectKey={projectKey}
              identity={{
                runId: slice.runId,
                suiteName: summary.suiteName,
                caseId: summary.caseId,
              }}
            />
            <span className="attest-status" data-tone="failing">
              <StatusMark tone="failing" />
              {summary.verdict === 'error' ? 'Error' : 'Failed'}
            </span>
          </li>
        ))}
      </ul>
      {count > FIRST_FAILED && (
        <button type="button" className="attest-mini-btn attest-more" onClick={() => setAll(!all)}>
          {all ? `Show the first ${FIRST_FAILED}` : `Show all ${count} failed cases`}
        </button>
      )}
    </section>
  );
};

export { FailedCases };
