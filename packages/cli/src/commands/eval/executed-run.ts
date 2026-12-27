import {
  evalRunFailureDetailsSchema,
  isJsonObject,
  parseWithSchema,
  type BaselineComparison,
  type EvalEvent,
  type EvalFinalResultData,
  type EvalRunFailureDetails,
  type EvalPassGateResult,
  type EvalRunSummary,
  type FailingCaseList,
  type SampledCaseList,
  type SelectionResult,
} from '@attest/contracts';
import { toFailingCaseList } from '@attest/core';

import type { SerializedCliFailure } from '../../errors/cli-error.js';

/** What human output says about a run that executed, whichever envelope it ended in. */
type ExecutedRun = FailingCaseList &
  SampledCaseList & {
    runId: string;
    summary: EvalRunSummary;
    selection: SelectionResult | undefined;
    comparison: BaselineComparison | undefined;
    junitPath: string | undefined;
    pass_gates?: readonly EvalPassGateResult[];
  };

/** Reads the run out of a final result, or nothing when the failure came before the run. */
const executedRun = (
  { result }: EvalFinalResultData,
  events: readonly EvalEvent[],
): ExecutedRun | undefined => {
  if (result.ok) {
    const {
      run_id,
      summary,
      selection,
      sampled_cases,
      omitted_sampled_cases,
      baseline_comparison,
      junit_path,
    } = result.result;

    return {
      runId: run_id,
      summary,
      selection,
      comparison: baseline_comparison,
      junitPath: junit_path,
      pass_gates: result.result.pass_gates,
      sampled_cases,
      omitted_sampled_cases,
      failing_cases: result.result.failing_cases ?? [],
      omitted_failing_cases: result.result.omitted_failing_cases ?? 0,
    };
  }

  const details = parseWithSchema(evalRunFailureDetailsSchema, result.error.details);
  const started = events[0];

  if (!details.ok) return undefined;

  const { run_id, summary, baseline_comparison, junit_path, ...lists } = details.value;

  return {
    runId: run_id,
    summary,
    comparison: baseline_comparison,
    junitPath: junit_path,
    pass_gates: lists.pass_gates,
    sampled_cases: lists.sampled_cases,
    omitted_sampled_cases: lists.omitted_sampled_cases,
    failing_cases: lists.failing_cases,
    omitted_failing_cases: lists.omitted_failing_cases,
    selection: started?.event === 'run_started' ? started.data.selection : undefined,
  };
};

/** Adds the executed run to a failure that came after its cases, such as a store that did not close. */
const withRunDetails = (
  failure: SerializedCliFailure,
  events: readonly EvalEvent[],
): SerializedCliFailure => {
  const completed = events.findLast((event) => event.event === 'run_completed');

  if (completed?.event !== 'run_completed') return failure;

  // The replaced result is the only place that has the inputs, the sampled cases and the comparison.
  const replaced = events.findLast((event) => event.event === 'result');
  const run = replaced?.event === 'result' ? executedRun(replaced.data, events) : undefined;

  const executed: EvalRunFailureDetails = {
    run_id: completed.data.run_id,
    status: 'failed',
    pass_gates: run?.pass_gates?.map((gate) => ({ ...gate, verdict: 'not_evaluated' })),
    summary: completed.data.summary,
    baseline_comparison: run?.comparison,
    junit_path: run?.junitPath,
    sampled_cases: run?.sampled_cases,
    omitted_sampled_cases: run?.omitted_sampled_cases,
    ...(run === undefined
      ? toFailingCaseList(
          events.flatMap((event) => (event.event === 'case_completed' ? [event.data] : [])),
        )
      : {
          failing_cases: run.failing_cases,
          omitted_failing_cases: run.omitted_failing_cases,
        }),
  };

  const { details } = failure.error;
  const existing = isJsonObject(details) ? details : undefined;

  return { ...failure, error: { ...failure.error, details: { ...existing, ...executed } } };
};

export { executedRun, withRunDetails, type ExecutedRun };
