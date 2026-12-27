import type { CaseRecord } from '@attest/core/records';
import { caseReason, caseRecordVerdict } from '@attest/core/records';
import { ValueBlock } from '../../components/values/value-block.js';

/** The agent's own error, when an error rather than a check stopped the case from passing. */
const agentFailure = (record: CaseRecord): string | undefined =>
  record.outcome === 'completed'
    ? (record.diagnostics.lifecycleError ?? record.response.error?.message)
    : record.errorMessage;

const oneLine = (text: string) => text.replaceAll(/\s+/gu, ' ').trim();

/**
 * Why the case did not pass, in the same words the terminal prints, then what a crashed agent
 * wrote to stderr. The reason is one bounded line, so a longer error message follows in full.
 */
const CaseFailure = ({ record }: { record: CaseRecord }) => {
  if (caseRecordVerdict(record) === 'pass') return null;

  const reason = caseReason(record);
  const message = agentFailure(record);
  const stderr = record.diagnostics.stderrExcerpt;

  return (
    <>
      <p className="attest-note" data-tone="error">
        {reason}
      </p>
      {message !== undefined && !reason.includes(oneLine(message)) && (
        <ValueBlock title="Error message" value={message} format="log" />
      )}
      {message !== undefined && stderr !== undefined && stderr.trim() !== '' && (
        <ValueBlock title="Agent stderr" value={stderr} format="log" />
      )}
    </>
  );
};

export { CaseFailure };
