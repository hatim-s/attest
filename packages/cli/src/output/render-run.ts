import { formatPassGate } from '@attest/contracts';
import type { RunShowResource } from '@attest/local';

import { toTerminalLine } from '../commands/shared/terminal-text.js';
import { renderCaseLine } from './render-case-line.js';

/** Renders one stored run: its counts, the listed cases with their reasons, and what to run next. */
const renderRun = (run: RunShowResource): string => {
  const { id, summary, cases, case_filter, omitted_cases, stories = [] } = run;
  const reason = run.reason?.code === 'hook_failed' ? run.reason.message : run.reason?.code;
  const branch = run.gitBranch === undefined ? '' : ` on ${toTerminalLine(run.gitBranch)}`;
  const problem = cases.find(({ verdict }) => verdict !== 'pass') ?? cases[0];

  return [
    `Run ${id}`,
    `  status: ${run.status}`,
    ...(reason === undefined ? [] : [`  reason: ${toTerminalLine(reason)}`]),
    ...(run.agent_ids === undefined ? [] : [`  agents: ${run.agent_ids.join(', ')}`]),
    ...(run.pass_gates ?? []).map((gate) => `  ${gate.test_id}: ${formatPassGate(gate)}`),
    `  created: ${run.createdAt}`,
    ...(run.finishedAt === undefined ? [] : [`  finished: ${run.finishedAt}`]),
    ...(run.gitSha === undefined ? [] : [`  commit: ${run.gitSha}${branch}`]),
    ...(summary === undefined
      ? []
      : [
          `  cases: ${summary.totalCases}`,
          `  passed: ${summary.passedCases}`,
          `  failed: ${summary.failedCases}`,
          `  errors: ${summary.errorCases}`,
          `  metric errors: ${summary.metricErrorCount}`,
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
            `  ${toTerminalLine(`${test_id}/${case_id}`)}`,
            ...turn_receipts.map(
              (turn) => `    Turn ${turn.turn_index} ${turn.verdict}  ${toTerminalLine(turn.path)}`,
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
