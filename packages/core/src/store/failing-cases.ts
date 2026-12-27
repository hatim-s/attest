import { FAILING_CASE_LIMIT, type FailingCase, type FailingCaseList } from '@attest/contracts';

/** Half of one JSONL event, so the final result still fits beside its other fields. */
const FAILING_CASE_BYTES = 8 * 1024;

const encoder = new TextEncoder();

/** Bounds the cases that did not pass to what one event can carry, keeping the given order. */
const toFailingCaseList = (cases: readonly FailingCase[]): FailingCaseList => {
  const listed: FailingCase[] = [];
  let bytes = 0;

  for (const entry of cases.slice(0, FAILING_CASE_LIMIT)) {
    bytes += encoder.encode(JSON.stringify(entry)).byteLength;

    if (bytes > FAILING_CASE_BYTES) break;
    listed.push(entry);
  }

  return { failing_cases: listed, omitted_failing_cases: cases.length - listed.length };
};

export { toFailingCaseList };
