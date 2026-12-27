import { useQuery } from '@tanstack/react-query';
import { caseReason, caseRecordVerdict } from '@tasdiq/core/records';
import { useDashboardSource } from '../../api/api-client-context.js';
import { caseRecordQueryOptions } from '../../api/queries/runs.js';
import { isFinalError } from '../../components/errors/failure.js';
import { shortRunId } from '../../lib/format.js';
import { caseOutput } from '../run-case/case-output.js';
import { OutputBlock } from '../run-case/output-block.js';

type CaseAnswersProps = {
  projectKey: string;
  suiteName: string;
  caseId: string;
  /** The runs that have this case, oldest first. A new or dropped case is in only one. */
  runIds: readonly string[];
};

/** One run's answer to the case, with the reason when it did not pass. */
const RunAnswer = ({
  projectKey,
  suiteName,
  caseId,
  runId,
}: Omit<CaseAnswersProps, 'runIds'> & { runId: string }) => {
  const source = useDashboardSource();

  const record = useQuery(caseRecordQueryOptions(source, projectKey, { runId, suiteName, caseId }));

  if (record.data === undefined)
    return (
      <div className="tasdiq-foot-row" role="status">
        {record.error === null ? (
          <span className="tasdiq-dim">Loading the answer in {shortRunId(runId)}...</span>
        ) : (
          <>
            <span>
              Could not load the answer in {shortRunId(runId)}. {record.error.message}
            </span>
            {!isFinalError(record.error) && (
              <button
                type="button"
                className="tasdiq-mini-btn"
                onClick={() => void record.refetch()}
              >
                Try again
              </button>
            )}
          </>
        )}
      </div>
    );

  return (
    <div className="tasdiq-answer">
      <OutputBlock title={`Answer in ${shortRunId(runId)}`} output={caseOutput(record.data)} />
      {caseRecordVerdict(record.data) !== 'pass' && (
        <p className="tasdiq-hot">{caseReason(record.data)}</p>
      )}
    </div>
  );
};

/** The old and the new answer to one case, next to each other. Read only when somebody asks. */
const CaseAnswers = ({ runIds, ...scope }: CaseAnswersProps) => (
  <div className="tasdiq-io tasdiq-answers">
    {runIds.map((runId) => (
      <RunAnswer key={runId} {...scope} runId={runId} />
    ))}
  </div>
);

export { CaseAnswers };
