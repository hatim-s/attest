import type { JsonValue } from '@tasdiq/contracts';
import type { CaseRecord, StoredStoryTurn } from '@tasdiq/core/records';
import type { CheckEvidence } from './case-checks.js';
import { caseOutput, type CaseOutput } from './case-output.js';
import { expectedOnTurn } from './story.js';

/** One request to the agent, what it answered, what was expected, and the checks on the answer. */
type Exchange = CheckEvidence & {
  /** A turn whose writer failed never sent an input. */
  input: CaseOutput;
  /** Absent on a turn whose error takes its place. */
  output?: CaseOutput;
  /** Next to an output when a hook failed after the agent had answered. */
  error?: string;
  /** Absent when the test gave none, and in records from before Tasdiq saved it. */
  expected: JsonValue | undefined;
};

const recordedInput = (input: JsonValue | undefined): CaseOutput =>
  input === undefined
    ? { kind: 'none', why: 'No input. The turn writer did not produce one.' }
    : { kind: 'value', value: input };

/** The case as a single exchange. */
const caseExchange = (record: CaseRecord): Exchange => {
  const { request, metrics, expectedMetrics, diagnostics } = record;
  const output = caseOutput(record);

  return {
    input: recordedInput(request?.input),
    output,
    expected: diagnostics.caseDefinition?.expected,
    metrics,
    // Checks run on an output, so a case without one has none that could have run.
    expectedMetrics: output.kind === 'value' ? expectedMetrics : [],
  };
};

/** One turn of a story as an exchange. */
const turnExchange = (turn: StoredStoryTurn, expectedMetrics: readonly string[]): Exchange => {
  const shared = { expected: turn.expected, metrics: turn.metrics };

  if (turn.ended_by === 'output')
    return {
      ...shared,
      input: recordedInput(turn.input),
      output: { kind: 'value', value: turn.output },
      expectedMetrics: expectedOnTurn(expectedMetrics, turn),
    };

  const { code, message } = turn.error;

  return {
    ...shared,
    input:
      turn.ended_by !== 'writer_error' && turn.input === undefined
        ? { kind: 'none', why: 'No input was recorded.' }
        : recordedInput(turn.input),
    output:
      turn.ended_by === 'hook_error' && turn.output !== undefined
        ? { kind: 'value', value: turn.output }
        : undefined,
    error: code === undefined ? message : `${code}: ${message}`,
    expectedMetrics: [],
  };
};

export { caseExchange, turnExchange, type Exchange };
