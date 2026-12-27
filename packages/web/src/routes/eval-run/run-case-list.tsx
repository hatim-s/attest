import { Link } from '@tanstack/react-router';
import type { CaseSummary } from '@attest/core/records';
import { StatusMark } from '../../components/marks/status-mark.js';
import { formatDuration } from '../../lib/format.js';

const VERDICT_WORDS = {
  pass: 'Passed',
  fail: 'Failed',
  error: 'Error',
} as const satisfies Record<CaseSummary['verdict'], string>;

/** Cases of the run, one linked row each; the evidence is on the case page. */
const RunCaseList = ({
  projectKey,
  runId,
  cases,
  positions,
}: {
  projectKey: string;
  runId: string;
  cases: readonly CaseSummary[];
  /** Position of each case in the run, counted from 1. A search leaves gaps. */
  positions: ReadonlyMap<string, number>;
}) => (
  <ul className="attest-rlist">
    {cases.map((summary) => (
      <li key={summary.caseId}>
        <Link
          to="/projects/$projectKey/evals/$suiteName/runs/$runId/cases/$caseId"
          params={{ projectKey, suiteName: summary.suiteName, runId, caseId: summary.caseId }}
          aria-label={`Case ${positions.get(summary.caseId)}, ${summary.caseId}: ${VERDICT_WORDS[summary.verdict]}`}
        >
          <StatusMark tone={summary.verdict === 'pass' ? 'passing' : 'failing'} />
          <span className="attest-pos">#{positions.get(summary.caseId)}</span>
          <span className="attest-nm">{summary.caseId}</span>
          <span className="attest-du">{formatDuration(summary.durationMs)}</span>
        </Link>
      </li>
    ))}
  </ul>
);

export { RunCaseList, VERDICT_WORDS };
