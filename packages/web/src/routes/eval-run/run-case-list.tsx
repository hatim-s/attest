import { Link } from '@tanstack/react-router';
import { caseCell } from '@tasdiq/core/analytics';
import type { CaseSummary } from '@tasdiq/core/records';
import { StatusMark } from '../../components/marks/status-mark.js';
import { VERDICT_TONES, VERDICT_WORDS } from '../../components/marks/verdict-words.js';
import { formatDuration } from '../../lib/format.js';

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
  <ul className="tasdiq-rlist">
    {cases.map((summary) => (
      <li key={summary.caseId}>
        <Link
          to="/projects/$projectKey/evals/$suiteName/runs/$runId/cases/$caseId"
          params={{ projectKey, suiteName: summary.suiteName, runId, caseId: summary.caseId }}
          aria-label={`Case ${positions.get(summary.caseId)}, ${summary.caseId}: ${VERDICT_WORDS[caseCell(summary)]}`}
        >
          <StatusMark tone={VERDICT_TONES[caseCell(summary)]} />
          <span className="tasdiq-pos">#{positions.get(summary.caseId)}</span>
          <span className="tasdiq-nm">{summary.caseId}</span>
          <span className="tasdiq-du">{formatDuration(summary.durationMs)}</span>
        </Link>
      </li>
    ))}
  </ul>
);

export { RunCaseList };
