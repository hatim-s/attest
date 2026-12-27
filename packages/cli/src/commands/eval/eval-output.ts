import { formatPassGate } from '@attest/contracts';
import {
  parseWithSchemaSync,
  evalFinalResultDataSchema,
  type CliExitCode,
  type EvalFinalResultData,
} from '@attest/contracts';

import type { SerializedCliFailure } from '../../errors/cli-error.js';
import { createCliFailureResult } from '../../output/cli-protocol.js';
import { renderCaseLine } from '../../output/render-case-line.js';
import { evalEvent, serializeEvalEvent } from './eval-event-stream.js';
import type { ExecutedRun } from './executed-run.js';

/** Wraps a failure as the final data of a failed `eval.run`. */
const failedRunResult = (failure: SerializedCliFailure): EvalFinalResultData =>
  parseWithSchemaSync(evalFinalResultDataSchema, {
    exit_code: failure.exitCode,
    result: createCliFailureResult('eval.run', failure.error),
  });

/** Prints a failure as the single `result` event of a JSONL eval stream. */
const renderEvalFailureEvent = (failure: SerializedCliFailure): string =>
  serializeEvalEvent(evalEvent(0, 'result', failedRunResult(failure), () => new Date()));

/** The last human line of every eval command, naming the outcome and exit code. */
const renderEvalResultLine = (exitCode: CliExitCode, verdict?: string): string => {
  const label = verdict ?? (exitCode === 130 ? 'CANCELLED' : 'ERROR');

  return `Result: ${label} (exit ${exitCode})`;
};

/** Renders the cases that did not pass, one line each, and how many the list leaves out. */
const renderFailingCases = (run: ExecutedRun): string[] => {
  const { failing_cases, omitted_failing_cases } = run;

  if (failing_cases.length + omitted_failing_cases === 0) return [];

  return [
    'Failing cases:',
    ...failing_cases.map(renderCaseLine),
    ...(omitted_failing_cases === 0
      ? []
      : [`  ${omitted_failing_cases} more not shown. attest show run ${run.runId} lists them.`]),
  ];
};

/** Names the cases a sample picked, so a person can rerun one with `--case`. */
const renderSampledCases = ({ sampled_cases, omitted_sampled_cases }: ExecutedRun): string[] => {
  if (sampled_cases === undefined) return [];
  const names = sampled_cases.map(({ test_id, case_id }) => `${test_id}/${case_id}`).join(', ');

  return [
    `  sampled: ${names}${omitted_sampled_cases ? `, and ${omitted_sampled_cases} more` : ''}`,
  ];
};

/** Says how the run compares with its baseline, and names the cases that passed there. */
const renderComparison = ({ comparison, runId }: ExecutedRun): string[] => {
  if (comparison === undefined) return [];
  const { baseline_run_id, counts, newly_errored } = comparison;
  const { regressed_cases, omitted_regressed_cases } = comparison;

  const changes = [
    `${counts.regressed} regressed`,
    `${counts.fixed} fixed`,
    ...(newly_errored === 0 ? [] : [`${newly_errored} newly errored`]),
  ];

  return [
    `Compared with ${baseline_run_id}: ${changes.join(', ')}`,
    ...regressed_cases.map(({ test_id, case_id }) => `  regressed: ${test_id}/${case_id}`),
    ...(omitted_regressed_cases === 0
      ? []
      : [
          `  ${omitted_regressed_cases} more not shown. attest diff ${baseline_run_id} ${runId} --output json lists them.`,
        ]),
  ];
};

/**
 * Suggests a comparison. A run that had a baseline already has its id. Otherwise the baseline is a
 * placeholder, because a finished eval knows only its own id.
 */
const renderDiffHint = ({ comparison, runId }: ExecutedRun): string[] =>
  comparison === undefined
    ? ['Compare with a baseline run:', `  attest diff <base-run-id> ${runId}`]
    : [`  attest diff ${comparison.baseline_run_id} ${runId}`];

/**
 * Renders a run that executed: its id, counts, the cases that did not pass, and the commands to
 * inspect, view and compare it. A failure before the run has only the result line.
 */
const renderHumanFinalResult = (
  data: EvalFinalResultData,
  run: ExecutedRun | undefined,
): string => {
  const verdict = data.result.ok ? data.result.result.verdict.toUpperCase() : undefined;
  const resultLine = renderEvalResultLine(data.exit_code, verdict);

  if (run === undefined) return resultLine;
  const { runId, selection, summary } = run;
  const [first] = run.failing_cases;
  const completed = data.result.ok ? data.result.result : undefined;

  return [
    `Run ${runId}`,
    ...(completed?.agent_ids === undefined ? [] : [`  agents: ${completed.agent_ids.join(', ')}`]),
    ...(run.pass_gates ?? []).map((gate) => `  ${gate.test_id}: ${formatPassGate(gate)}`),
    `  cases: ${summary.total_cases}`,
    ...(selection === undefined
      ? []
      : [
          `  selection: ${selection.selected_cases} of ${selection.total_cases} cases, ${selection.matched_cases} matched`,
          ...(selection.sample === undefined ? [] : [`  sample seed: ${selection.sample.seed}`]),
          ...renderSampledCases(run),
        ]),
    `  passed: ${summary.passed_cases}`,
    `  failed: ${summary.failed_cases}`,
    `  errors: ${summary.error_cases}`,
    `  metric errors: ${summary.metric_error_count}`,
    ...renderFailingCases(run),
    ...(data.result.ok ? data.result.warnings.map(({ message }) => `  Warning: ${message}`) : []),
    ...renderComparison(run),
    'Next:',
    ...(first === undefined
      ? []
      : [`  attest show case ${first.case_id} --test ${first.test_id} --run ${runId}`]),
    `  attest show run ${runId}`,
    `  attest report ${runId}`,
    '  attest web --no-open',
    ...renderDiffHint(run),
    resultLine,
  ].join('\n');
};

export { failedRunResult, renderEvalFailureEvent, renderEvalResultLine, renderHumanFinalResult };
