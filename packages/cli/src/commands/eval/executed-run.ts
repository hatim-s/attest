import {
  evalRunFailureDetailsSchema,
  isJsonObject,
  parseWithSchema,
  type CaseSelectionSummary,
  type EvalEvent,
  type EvalFinalResultData,
  type EvalRunFailureDetails,
  type EvalRunSummary,
  type FailingCaseList,
  type SampledCaseList,
} from '@attest/contracts';
import { toFailingCaseList } from '@attest/core';

import type { SerializedCliFailure } from '../../errors/cli-error.js';

/** What human output says about a run that executed, whichever envelope it ended in. */
type ExecutedRun = FailingCaseList &
  SampledCaseList & {
    runId: string;
    summary: EvalRunSummary;
    selection: CaseSelectionSummary | undefined;
  };

/** Reads the run out of a final result, or nothing when the failure came before the run. */
const executedRun = (
  { result }: EvalFinalResultData,
  events: readonly EvalEvent[],
): ExecutedRun | undefined => {
  if (result.ok) {
    const { run_id, summary, selection, sampled_cases, omitted_sampled_cases } = result.result;

    const failing =
      result.result.verdict === 'fail'
        ? result.result
        : { failing_cases: [], omitted_failing_cases: 0 };

    return {
      runId: run_id,
      summary,
      selection,
      sampled_cases,
      omitted_sampled_cases,
      failing_cases: failing.failing_cases,
      omitted_failing_cases: failing.omitted_failing_cases,
    };
  }

  const details = parseWithSchema(evalRunFailureDetailsSchema, result.error.details);
  const started = events[0];

  if (!details.ok) return undefined;

  const { run_id, summary, ...lists } = details.value;

  return {
    runId: run_id,
    summary,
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

  // The replaced result is the only place that names the sampled cases.
  const replaced = events.findLast((event) => event.event === 'result');
  const run = replaced?.event === 'result' ? executedRun(replaced.data, events) : undefined;

  const executed: EvalRunFailureDetails = {
    run_id: completed.data.run_id,
    status: 'failed',
    summary: completed.data.summary,
    sampled_cases: run?.sampled_cases,
    omitted_sampled_cases: run?.omitted_sampled_cases,
    ...toFailingCaseList(
      events.flatMap((event) => (event.event === 'case_completed' ? [event.data] : [])),
    ),
  };

  const { details } = failure.error;
  const existing = isJsonObject(details) ? details : undefined;

  return { ...failure, error: { ...failure.error, details: { ...existing, ...executed } } };
};

export { executedRun, withRunDetails, type ExecutedRun };
