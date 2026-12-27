import { isString, type CaseDetail, type JsonValue } from '@attest/contracts';

/** Longest value printed for a person. JSON output is never cut. */
const HUMAN_VALUE_LIMIT = 4_000;

/** Removes terminal control sequences from stored agent text, and keeps its lines and tabs. */
const toPrintable = (text: string): string =>
  text
    .replaceAll(/\p{Cc}\[[0-?]*[ -/]*[@-~]/gu, '')
    .replaceAll('\r\n', '\n')
    .replaceAll(/[^\P{Cc}\n\t]/gu, '');

const indent = (text: string, spaces = 2): string[] =>
  toPrintable(text)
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

const renderExpected = ({ expected, expected_state }: CaseDetail): string[] => {
  if (expected !== undefined) return ['Expected:', ...renderValue(expected)];

  return [
    expected_state === 'none'
      ? 'Expected: none authored'
      : 'Expected: unknown. The project files for this case changed since the run.',
  ];
};

const renderOutcome = ({ error, output }: CaseDetail): string[] => {
  if (error !== undefined) {
    const code = error.code === undefined ? '' : `${error.code}: `;

    return ['Error:', ...indent(clipHead(`${code}${error.message}`))];
  }

  return output === undefined ? ['Output: none'] : ['Output:', ...renderValue(output)];
};

const renderMetric = (metric: CaseDetail['metrics'][number]): string[] => {
  const rationale =
    metric.rationale === undefined ? [] : indent(`rationale: ${clipHead(metric.rationale)}`, 4);

  if (metric.status === 'error')
    return [
      `  ERROR  ${metric.name} (${metric.kind})`,
      ...indent(`${metric.error.kind}: ${clipHead(metric.error.message)}`, 4),
      ...rationale,
    ];

  return [
    `  ${metric.pass ? 'PASS ' : 'FAIL '}  ${metric.name} (${metric.kind})  score ${metric.score}`,
    ...metric.failed_checks.flatMap((reason) => indent(`failed check: ${clipHead(reason)}`, 4)),
    ...rationale,
  ];
};

const renderTrace = ({ trace }: CaseDetail): string => {
  if (trace === undefined) return 'Trace: none';
  const kinds = Object.entries(trace.spans_by_kind).map(([kind, count]) => `${count} ${kind}`);

  return `Trace: ${trace.span_count} spans, ${trace.error_span_count} failed, ${Math.round(trace.duration_ms)} ms (${kinds.join(', ')})`;
};

/** Renders one stored case so a person can see why it ended the way it did. */
const renderCaseDetail = (detail: CaseDetail): string => {
  const { case_id, lifecycle_error, metrics, reason, run_id, stderr_excerpt, test_id } = detail;

  return [
    `Case ${test_id}/${case_id}`,
    `  run: ${run_id}`,
    `  verdict: ${detail.verdict}`,
    ...(reason === undefined ? [] : [`  reason: ${reason}`]),
    `  started: ${detail.started_at}`,
    `  duration: ${Math.round(detail.duration_ms)} ms, attempts: ${detail.attempt_count}`,
    'Input:',
    ...renderValue(detail.input),
    ...renderExpected(detail),
    ...renderOutcome(detail),
    ...(lifecycle_error === undefined
      ? []
      : ['Lifecycle error:', ...indent(clipHead(lifecycle_error))]),
    ...(stderr_excerpt === undefined
      ? []
      : ['Stderr excerpt:', ...indent(clipTail(stderr_excerpt))]),
    'Metrics:',
    ...(metrics.length === 0 ? ['  none evaluated'] : metrics.flatMap(renderMetric)),
    renderTrace(detail),
    'Next:',
    `  attest show run ${run_id}`,
    `  attest report ${run_id}`,
  ].join('\n');
};

export { renderCaseDetail };
