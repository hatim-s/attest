import { formatPassGate, type RunDetail } from '@attest/contracts';

import { renderCaseLine } from './render-case-line.js';

/** Renders one stored run: its counts, the listed cases with their reasons, and what to run next. */
const renderRun = (run: RunDetail): string => {
  const { run_id: id, summary, cases, case_filter, omitted_cases, stories = [] } = run;
  const branch = run.git_branch === undefined ? '' : ` on ${run.git_branch}`;
  const problem = cases.find(({ verdict }) => verdict !== 'pass') ?? cases[0];

  return [
    `Run ${id}`,
    `  status: ${run.status}`,
    ...(run.test_ids === undefined ? [] : [`  tests: ${run.test_ids.join(', ')}`]),
    ...(run.agent_ids === undefined ? [] : [`  agents: ${run.agent_ids.join(', ')}`]),
    ...(run.pass_gates ?? []).map((gate) => `  ${gate.test_id}: ${formatPassGate(gate)}`),
    `  created: ${run.created_at}`,
    ...(run.finished_at === undefined ? [] : [`  finished: ${run.finished_at}`]),
    ...(run.git_sha === undefined ? [] : [`  commit: ${run.git_sha}${branch}`]),
    ...(summary === undefined
      ? []
      : [
          `  cases: ${summary.total_cases}`,
          `  passed: ${summary.passed_cases}`,
          `  failed: ${summary.failed_cases}`,
          `  errors: ${summary.error_cases}`,
          `  metric errors: ${summary.metric_error_count}`,
        ]),
    case_filter === 'all' ? 'Cases:' : 'Failing cases:',
    ...(cases.length === 0 ? ['  none'] : cases.map(renderCaseLine)),
    ...(omitted_cases === 0
      ? []
      : [`  ${omitted_cases} more not shown. attest report ${id} includes them.`]),
    ...(stories.length === 0
      ? []
      : [
          'Stories:',
          ...stories.flatMap(({ test_id, case_id, turn_receipts }) => [
            `  ${test_id}/${case_id}`,
            ...turn_receipts.map(
              (turn) => `    Turn ${turn.turn_index} ${turn.verdict}  ${turn.path}`,
            ),
          ]),
        ]),
    'Next:',
    ...(problem === undefined
      ? []
      : [`  attest show case ${problem.case_id} --test ${problem.test_id} --run ${id}`]),
    ...(case_filter === 'all' ? [] : [`  attest show run ${id} --cases all`]),
    `  attest report ${id}`,
  ].join('\n');
};

export { renderRun };
