import { isString, type CaseDetail, type CaseTurn, type JsonValue } from '@attest/contracts';
import { askedCorrections, correctionRoute, formatScore, storyStop } from '@attest/core';

import { toTerminalLine, toTerminalText } from '../commands/shared/terminal-text.js';

/** Longest value printed for a person. JSON output is never cut. */
const HUMAN_VALUE_LIMIT = 4_000;

const indent = (text: string, spaces = 2): string[] =>
  toTerminalText(text)
    .trimEnd()
    .split('\n')
    .map((line) => `${' '.repeat(spaces)}${line}`);

const clipHead = (text: string): string =>
  text.length <= HUMAN_VALUE_LIMIT
    ? text
    : `${text.slice(0, HUMAN_VALUE_LIMIT)}\n(${text.length - HUMAN_VALUE_LIMIT} more characters. --output json prints them.)`;

/** The end of stderr names the error, so a long excerpt loses its start. */
const clipTail = (text: string): string =>
  text.length <= HUMAN_VALUE_LIMIT
    ? text
    : `(${text.length - HUMAN_VALUE_LIMIT} earlier characters. --output json prints them.)\n${text.slice(-HUMAN_VALUE_LIMIT)}`;

const renderValue = (value: JsonValue): string[] =>
  indent(clipHead(isString(value) ? value : JSON.stringify(value, undefined, 2)));

const renderExpected = ({ expected }: Pick<CaseDetail, 'expected'>): string[] =>
  expected === undefined ? [] : ['Expected:', ...renderValue(expected)];

/** Prints the error, the output, or both when a hook failed after the agent had answered. */
const renderOutcome = ({ error, output }: Pick<CaseDetail, 'error' | 'output'>): string[] => {
  const answer = output === undefined ? [] : ['Output:', ...renderValue(output)];

  if (error === undefined) return output === undefined ? ['Output: none'] : answer;
  const code = error.code === undefined ? '' : `${error.code}: `;

  return ['Error:', ...indent(clipHead(`${code}${error.message}`)), ...answer];
};

const renderMetric = (metric: CaseDetail['metrics'][number]): string[] => {
  const rationale =
    metric.rationale === undefined ? [] : indent(`rationale: ${clipHead(metric.rationale)}`, 4);

  if (metric.status === 'error') {
    const { kind, message, stderr_excerpt } = metric.error;

    return [
      `  ERROR  ${metric.metric_id} (${metric.kind})`,
      ...indent(`${kind}: ${clipHead(message)}`, 4),
      ...(stderr_excerpt === undefined
        ? []
        : ['    stderr:', ...indent(clipTail(stderr_excerpt), 6)]),
      ...rationale,
    ];
  }

  return [
    `  ${metric.pass ? 'PASS ' : 'FAIL '}  ${metric.metric_id} (${metric.kind})  score ${formatScore(metric.score)}`,
    ...metric.failed_checks.flatMap((reason) => indent(`failed check: ${clipHead(reason)}`, 4)),
    ...(metric.corrections ?? []).flatMap(({ id, instruction }) =>
      indent(`correction ${id}: ${clipHead(instruction)}`, 4),
    ),
    ...rationale,
  ];
};

const renderMetrics = (metrics: CaseDetail['metrics']): string[] => [
  'Metrics:',
  ...(metrics.length === 0 ? ['  none evaluated'] : metrics.flatMap(renderMetric)),
];

/**
 * Says who wrote a turn, because a generated input differs between runs. A writer that failed wrote
 * nothing, so only its instructions are left to show.
 */
const renderWriter = ({ ended_by, generated_by }: CaseTurn): string[] => {
  if (generated_by === undefined) return [];
  const { instructions, writer } = generated_by;

  const name =
    'model' in writer
      ? `model ${toTerminalLine(writer.model)}`
      : `agent ${toTerminalLine(writer.agent_id)}`;

  const title =
    ended_by === 'writer_error' ? `Instructions for ${name}:` : `Written by ${name} from:`;

  return [title, ...indent(clipHead(instructions))];
};

/** Says where the corrections of a turn went. The metrics above it list them. */
const renderCorrections = ({ metrics }: CaseTurn, next: CaseTurn | undefined): string[] => {
  const asked = askedCorrections(
    metrics.flatMap((metric) =>
      metric.status === 'evaluated'
        ? [{ metricName: metric.metric_id, corrections: metric.corrections }]
        : [],
    ),
  );

  if (asked.length === 0) return [];

  const route = correctionRoute(next && { ...next, written: next.generated_by !== undefined });

  const repeated = asked.flatMap(({ id, metricName, repeated }) =>
    repeated && next !== undefined
      ? indent(
          `${toTerminalLine(id)} asked by ${toTerminalLine(metricName)} was not sent, because an earlier one has the same id.`,
        )
      : [],
  );

  return [`Corrections: ${toTerminalLine(route)}`, ...repeated];
};

const renderTurn = (turn: CaseTurn, next: CaseTurn | undefined): string[] => [
  `Turn ${turn.turn_index} "${toTerminalLine(turn.turn_id)}": ${turn.verdict}, ${Math.round(turn.duration_ms)} ms`,
  ...[
    ...renderWriter(turn),
    ...(turn.input === undefined ? ['Input: none'] : ['Input:', ...renderValue(turn.input)]),
    ...renderOutcome(turn),
    ...renderExpected(turn),
    ...renderMetrics(turn.metrics),
    ...renderCorrections(turn, next),
  ].map((line) => `  ${line}`),
];

/** Renders a story turn by turn, after the turn it stopped at when it did not run to its end. */
const renderStory = (turns: readonly CaseTurn[], detail: CaseDetail): string[] => {
  const stop = storyStop(turns, detail.outcome === 'completed' ? undefined : detail.error?.message);

  return [
    ...(stop === undefined ? [] : [toTerminalLine(stop)]),
    ...turns.flatMap((turn, index) => renderTurn(turn, turns[index + 1])),
  ];
};

/**
 * Renders the evidence of a story turn by turn, and of any other case once. A story recorded
 * before Attest kept the turn a hook broke can have no turns, and then the case still has its input.
 */
const renderEvidence = (detail: CaseDetail): string[] =>
  detail.turns === undefined || detail.turns.length === 0
    ? [
        ...(detail.input === undefined
          ? ['Input: none']
          : ['Input:', ...renderValue(detail.input)]),
        ...renderOutcome(detail),
        ...renderExpected(detail),
        ...renderMetrics(detail.metrics),
      ]
    : renderStory(detail.turns, detail);

const renderTrace = ({ trace }: CaseDetail): string[] => {
  if (trace === undefined) return ['Trace: none'];
  const { omitted_tool_calls: omitted, tool_calls: tools } = trace;
  const kinds = Object.entries(trace.spans_by_kind).map(([kind, count]) => `${count} ${kind}`);

  return [
    `Trace: ${trace.span_count} spans, ${trace.error_span_count} failed, ${Math.round(trace.duration_ms)} ms (${kinds.join(', ')})`,
    ...(tools.length === 0
      ? []
      : [
          `  tools: ${toTerminalLine(tools.join(', '))}${omitted > 0 ? `, and ${omitted} more` : ''}`,
        ]),
  ];
};

/** Renders one stored case so a person can see why it ended the way it did. */
const renderCaseDetail = (detail: CaseDetail): string => {
  const { case_id, lifecycle_error, reason, run_id, stderr_excerpt, test_id } = detail;

  return [
    `Case ${toTerminalLine(`${test_id}/${case_id}`)}`,
    `  run: ${run_id}`,
    `  verdict: ${detail.verdict}`,
    ...(reason === undefined ? [] : [`  reason: ${toTerminalLine(reason)}`]),
    `  started: ${detail.started_at}`,
    `  duration: ${Math.round(detail.duration_ms)} ms, attempts: ${detail.attempt_count}`,
    ...detail.warnings.map(({ message }) => `  warning: ${toTerminalLine(message)}`),
    ...renderEvidence(detail),
    ...(lifecycle_error === undefined
      ? []
      : ['Lifecycle error:', ...indent(clipHead(lifecycle_error))]),
    ...(stderr_excerpt === undefined
      ? []
      : ['Stderr excerpt:', ...indent(clipTail(stderr_excerpt))]),
    ...renderTrace(detail),
    'Next:',
    `  attest show run ${run_id}`,
    `  attest report ${run_id}`,
  ].join('\n');
};

export { renderCaseDetail };
