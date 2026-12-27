import { isJsonValue, type JsonValue } from '@attest/contracts';
import type { CaseRecord } from '@attest/core/records';

type CaseOutput = { kind: 'value'; value: JsonValue } | { kind: 'none'; why: string };

/** The agent's answer: `response.output` and nothing around it, or why there is none. */
const caseOutput = (record: CaseRecord): CaseOutput => {
  if (record.outcome !== 'completed')
    return { kind: 'none', why: 'No output. The agent call did not complete.' };

  return isJsonValue(record.response.output)
    ? { kind: 'value', value: record.response.output }
    : { kind: 'none', why: 'No output. The agent returned an error.' };
};

export { caseOutput, type CaseOutput };
