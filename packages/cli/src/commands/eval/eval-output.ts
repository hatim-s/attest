import { formatPassGate } from '@tasdiq/contracts';
import {
  parseWithSchemaSync,
  evalFinalResultDataSchema,
  type CliExitCode,
  type EvalFinalResultData,
} from '@tasdiq/contracts';
import { changePhrase } from '@tasdiq/core';

import type { RunConfigurationOptions } from '@tasdiq/local/eval';

import {
  TasdiqCliError,
  serializeCliError,
  type SerializedCliFailure,
} from '../../errors/cli-error.js';
import { createCliFailureResult } from '../../output/cli-protocol.js';
import { toTerminalLine } from '../shared/terminal-text.js';
import { renderCaseLine } from '../../output/render-case-line.js';
import { renderChangedCases } from '../../output/render-changed-cases.js';
import { evalEvent, serializeEvalEvent } from './eval-event-stream.js';
import type { ExecutedRun } from './executed-run.js';

/** Wraps a failure as the final data of a failed `eval.run`. */
const failedRunResult = (failure: SerializedCliFailure): EvalFinalResultData =>
  parseWithSchemaSync(evalFinalResultDataSchema, {
    exit_code: failure.exitCode,
    result: createCliFailureResult('eval.run', failure.error),
  });

/** Turns the failure of a run into its final result, with the command that shows the first cause. */
const terminalRunFailure: RunConfigurationOptions['terminalFailure'] = (
  code,
  message,
  details,
  options,
) => {
  const errored = details?.failing_cases.find(({ verdict }) => verdict === 'error');

  const hint =
    code === 'run_failed' && details !== undefined && errored !== undefined
      ? `${options?.retryable === false ? 'Another run would fail the same way. ' : ''}Run \`tasdiq show case ${errored.case_id} --test ${errored.test_id} --run ${details.run_id}\` to see what went wrong.`
      : undefined;

  return failedRunResult(
    serializeCliError(new TasdiqCliError(code, message, { ...options, details, hint })),
  );
};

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
      : [`  ${omitted_failing_cases} more not shown. tasdiq show run ${run.runId} lists them.`]),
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
  const { baseline_run_id, counts, newly_errored_count } = comparison;
  const { regressed_cases, omitted_regressed_cases } = comparison;

  return [
    `Compared with ${baseline_run_id}: ${changePhrase({ counts, newlyErrored: newly_errored_count })}`,
    ...renderChangedCases({
      change: 'regressed',
      cases: regressed_cases,
      omitted: omitted_regressed_cases,
      listCommand: `tasdiq diff ${baseline_run_id} ${runId} --output json`,
    }),
  ];
};

/**
 * Suggests a comparison: the full one with the baseline this run had, or a baseline for the next
 * run. `latest` finds completed runs only, so a run that did not complete is no baseline.
 */
const renderDiffHint = ({ comparison, runId }: ExecutedRun, completed: boolean): string[] => {
  if (comparison !== undefined) return [`  tasdiq diff ${comparison.baseline_run_id} ${runId}`];

  return completed ? ['To compare the next run with this one, pass --baseline latest.'] : [];
};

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
          `  selection: ${selection.selected_cases} of ${selection.available_cases} cases, ${selection.matched_cases} matched`,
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
    ...(run.junitPath === undefined ? [] : [`JUnit file: ${toTerminalLine(run.junitPath)}`]),
    'Next:',
    ...(first === undefined
      ? []
      : [`  tasdiq show case ${first.case_id} --test ${first.test_id} --run ${runId}`]),
    `  tasdiq show run ${runId}`,
    `  tasdiq report ${runId}`,
    '  tasdiq web --no-open',
    ...renderDiffHint(run, completed !== undefined),
    resultLine,
  ].join('\n');
};

export {
  failedRunResult,
  renderEvalFailureEvent,
  renderEvalResultLine,
  renderHumanFinalResult,
  terminalRunFailure,
};
