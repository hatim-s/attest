import { Link } from '@tanstack/react-router';
import type { CaseHistoryPage } from '@tasdiq/core/records';
import { StatusMark } from '../../components/marks/status-mark.js';
import { formatStarted, shortRunId } from '../../lib/format.js';
import { VERDICT_TONES, VERDICT_WORDS } from '../../components/marks/verdict-words.js';
import { ROW_LINK, rowLinkProps } from '../../lib/row-link.js';

type CaseOutcomesProps = {
  projectKey: string;
  suiteName: string;
  caseId: string;
  /** Newest first. */
  outcomes: readonly CaseHistoryPage['items'][number][];
};

/** The case's result in each run, each linked to the case in that run. */
const CaseOutcomes = ({ projectKey, suiteName, caseId, outcomes }: CaseOutcomesProps) => (
  <table className="tasdiq-table">
    <caption className="tasdiq-sr-only">Outcomes of {caseId} by run, newest first</caption>
    <thead>
      <tr>
        <th scope="col">Run</th>
        <th scope="col">Result</th>
        <th scope="col">Started</th>
      </tr>
    </thead>
    <tbody>
      {outcomes.map((outcome) => (
        <tr key={outcome.runId} {...rowLinkProps}>
          <td className="tasdiq-nw">
            <Link
              {...ROW_LINK}
              className="tasdiq-rowlink tasdiq-mono"
              to="/projects/$projectKey/evals/$suiteName/runs/$runId/cases/$caseId"
              params={{ projectKey, suiteName, runId: outcome.runId, caseId }}
              title={outcome.runId}
              aria-label={`Open ${caseId} in run ${shortRunId(outcome.runId)}`}
            >
              {shortRunId(outcome.runId)}
            </Link>
          </td>
          <td>
            <span className="tasdiq-status" data-tone={VERDICT_TONES[outcome.cell]}>
              <StatusMark tone={VERDICT_TONES[outcome.cell]} />
              {VERDICT_WORDS[outcome.cell]}
            </span>
          </td>
          <td className="tasdiq-nw tasdiq-dim">{formatStarted(outcome.createdAt)}</td>
        </tr>
      ))}
    </tbody>
  </table>
);

export { CaseOutcomes };
