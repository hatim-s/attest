import { isString, type CaseDetail, type CaseTurn, type JsonValue } from '@attest/contracts';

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

const renderExpected = ({ expected, expected_state, expected_source }: CaseDetail): string[] => {
  const heading =
    expected_source === 'project' ? 'Expected from project (older run):' : 'Expected:';

  if (expected !== undefined) return [heading, ...renderValue(expected)];

  return [
    expected_state === 'none'
      ? `${heading} none authored`
      : 'Expected: unknown. The project file that holds this case changed since the run.',
  ];
};

const renderOutcome = ({ error, output }: Pick<CaseDetail, 'error' | 'output'>): string[] => {
  if (error !== undefined) {
    const code = error.code === undefined ? '' : `${error.code}: `;

    return ['Error:', ...indent(clipHead(`${code}${error.message}`))];
  }

  return output === undefined ? ['Output: none'] : ['Output:', ...renderValue(output)];
};

const renderMetric = (metric: CaseDetail['metrics'][number]): string[] => {
  const rationale =
    metric.rationale === undefined ? [] : indent(`rationale: ${clipHead(metric.rationale)}`, 4);

  if (metric.status === 'error') {
    const { kind, message, stderr_excerpt } = metric.error;

    return [
      `  ERROR  ${metric.name} (${metric.kind})`,
      ...indent(`${kind}: ${clipHead(message)}`, 4),
      ...(stderr_excerpt === undefined
        ? []
        : ['    stderr:', ...indent(clipTail(stderr_excerpt), 6)]),
      ...rationale,
    ];
  }

  return [
    `  ${metric.pass ? 'PASS ' : 'FAIL '}  ${metric.name} (${metric.kind})  score ${metric.score}`,
    ...metric.failed_checks.flatMap((reason) => indent(`failed check: ${clipHead(reason)}`, 4)),
    ...rationale,
  ];
};

const renderMetrics = (metrics: CaseDetail['metrics']): string[] => [
  'Metrics:',
  ...(metrics.length === 0 ? ['  none evaluated'] : metrics.flatMap(renderMetric)),
];

/** Says who wrote a turn, because a generated input differs between runs. */
const renderWriter = ({ generated_by }: CaseTurn): string[] => {
  if (generated_by === undefined) return [];
  const { instructions, writer } = generated_by;
  const name = 'model' in writer ? `model ${writer.model}` : `agent ${writer.agent_id}`;

  return [`Written by ${name} from:`, ...indent(clipHead(instructions))];
};

const renderTurn = (turn: CaseTurn): string[] => [
  `Turn ${turn.turn_index} "${turn.turn_id}": ${turn.verdict}, ${Math.round(turn.duration_ms)} ms`,
  ...[
    ...renderWriter(turn),
    ...(turn.input === undefined ? ['Input: none'] : ['Input:', ...renderValue(turn.input)]),
    ...(turn.expected === undefined ? [] : ['Expected:', ...renderValue(turn.expected)]),
    ...renderOutcome(turn),
    ...renderMetrics(turn.metrics),
  ].map((line) => `  ${line}`),
];

/** Renders the evidence of a story turn by turn, and of any other case once. */
const renderEvidence = (detail: CaseDetail): string[] =>
  detail.turns === undefined
    ? [
        'Input:',
        ...renderValue(detail.input),
        ...renderExpected(detail),
        ...renderOutcome(detail),
        ...renderMetrics(detail.metrics),
      ]
    : [
        ...(detail.expected_source === 'project'
          ? ['Story expectations read from the project for this older run.']
          : []),
        ...detail.turns.flatMap(renderTurn),
      ];

const renderTrace = ({ trace }: CaseDetail): string => {
  if (trace === undefined) return 'Trace: none';
  const kinds = Object.entries(trace.spans_by_kind).map(([kind, count]) => `${count} ${kind}`);

  return `Trace: ${trace.span_count} spans, ${trace.error_span_count} failed, ${Math.round(trace.duration_ms)} ms (${kinds.join(', ')})`;
};

/** Renders one stored case so a person can see why it ended the way it did. */
const renderCaseDetail = (detail: CaseDetail): string => {
  const { case_id, lifecycle_error, reason, run_id, stderr_excerpt, test_id } = detail;

  return [
    `Case ${test_id}/${case_id}`,
    `  run: ${run_id}`,
    `  verdict: ${detail.verdict}`,
    ...(reason === undefined ? [] : [`  reason: ${reason}`]),
    `  started: ${detail.started_at}`,
    `  duration: ${Math.round(detail.duration_ms)} ms, attempts: ${detail.attempt_count}`,
    ...renderEvidence(detail),
    ...(lifecycle_error === undefined
      ? []
      : ['Lifecycle error:', ...indent(clipHead(lifecycle_error))]),
    ...(stderr_excerpt === undefined
      ? []
      : ['Stderr excerpt:', ...indent(clipTail(stderr_excerpt))]),
    renderTrace(detail),
    'Next:',
    `  attest show run ${run_id}`,
    `  attest report ${run_id}`,
  ].join('\n');
};

export { renderCaseDetail };
