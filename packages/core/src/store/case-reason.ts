import {
  CASE_REASON_LIMIT,
  isJsonArray,
  isJsonObject,
  isString,
  type JsonValue,
} from '@attest/contracts';
import { formatScore } from '../records/format-score.js';
import type { StoredStoryTurn } from './internal/record-schema.js';
import type { CaseRecord, StoredMetricEvaluation } from './types.js';

type CompletedCaseRecord = Extract<CaseRecord, { outcome: 'completed' }>;

type FailedCaseRecord = Exclude<CaseRecord, CompletedCaseRecord>;

type SharedEvidence = 'diagnostics' | 'expectedMetrics' | 'metrics';

/** The stored fields a reason reads. A full case record has them all. */
type CaseReasonEvidence =
  | Pick<CompletedCaseRecord, SharedEvidence | 'outcome' | 'response'>
  | Pick<FailedCaseRecord, SharedEvidence | 'outcome' | 'errorCode' | 'errorMessage'>;

/** Keeps room for the stderr line, which usually names the real cause. */
const ERROR_MESSAGE_LIMIT = 160;

const COMPARISON_VALUE_LIMIT = 60;

const UNKNOWN_REASON = 'No failed check was recorded.';

/** Lines a crashed process prints around its error: code frames, carets and runtime banners. */
const STDERR_NOISE = /^(?:[\s\p{P}\p{S}]*|Node\.js v\S+|Bun v\S+.*)$/u;

const STACK_FRAME = /^\s+at |^\s+File "/u;

/** Flattens text to one printable line, so stored output cannot move a terminal's cursor. */
const toSingleLine = (text: string): string =>
  text
    .replaceAll(/\p{Cc}\[[0-?]*[ -/]*[@-~]/gu, '')
    .replaceAll(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim();

const clip = (text: string, limit: number): string => {
  if (text.length <= limit) return text;

  // A cut inside a surrogate pair would leave half a character.
  return `${text
    .slice(0, limit - 3)
    .replace(/[\uD800-\uDBFF]$/u, '')
    .trimEnd()}...`;
};

/**
 * Picks the line of stderr most likely to name the error. Python ends with it, while Node.js prints
 * it above an indented stack, so the last line that is not indented wins.
 */
const lastUsefulStderrLine = (stderr: string): string | undefined => {
  const lines = stderr
    .split(/\r?\n/u)
    .filter((line) => !STACK_FRAME.test(line) && !STDERR_NOISE.test(toSingleLine(line)));

  const line = lines.findLast((candidate) => !/^\s/u.test(candidate)) ?? lines.at(-1);

  return line === undefined ? undefined : toSingleLine(line);
};

/** Joins an error to its stderr line, unless the message already quotes that line. */
const describeError = (code: string, message: string, stderr: string | undefined): string => {
  const error = `${code}: ${toSingleLine(message)}`;
  const line = stderr === undefined ? undefined : lastUsefulStderrLine(stderr);

  return line === undefined || error.includes(line)
    ? error
    : `${clip(error, ERROR_MESSAGE_LIMIT)} (stderr: ${line})`;
};

/** Shortens a JSON snippet at a token boundary, keeping strings quoted. */
const displayComparisonValue = (value: JsonValue): string => {
  const json = JSON.stringify(value);

  if (json.length <= COMPARISON_VALUE_LIMIT) return json;

  const quote = isString(value) ? '"' : '';
  const budget = COMPARISON_VALUE_LIMIT - 3 - quote.length;
  let head = '';

  for (const [token] of json.matchAll(/\\(?:u[0-9a-f]{4}|.)|[\s\S]/giu)) {
    if (head.length + token.length > budget) break;
    head += token;
  }

  return head + '...' + quote;
};

/** Names the child that matched a negated check. */
const forbiddenMatch = (match: JsonValue): string => {
  if (isJsonObject(match)) {
    const { equals, contains } = match;
    const operator = equals === undefined ? 'contains' : 'equals';
    const check = equals ?? contains;

    if (isJsonObject(check) && isString(check.path)) {
      const value = check.value === undefined ? check.value_from : check.value;

      if (value !== undefined) return `${check.path} ${operator} ${displayComparisonValue(value)}`;
    }
  }

  return displayComparisonValue(match);
};

/** Formats only stored, already redacted comparison values. */
const checkReason = (check: JsonValue): string[] => {
  if (!isJsonObject(check) || check.passed !== false) return [];
  const { comparison } = check;

  if (
    isJsonObject(comparison) &&
    isString(comparison.path) &&
    comparison.actual !== undefined &&
    comparison.expected !== undefined
  ) {
    const actual = displayComparisonValue(comparison.actual);
    const expected = displayComparisonValue(comparison.expected);
    const location = comparison.path === '$.output' ? '' : `at ${comparison.path}: `;

    const message =
      comparison.operator === 'contains'
        ? `${actual} does not contain ${expected}`
        : `expected ${expected}, got ${actual}`;

    return [location + message];
  }

  if (check.match !== undefined) return [`forbidden match: ${forbiddenMatch(check.match)}`];

  if (isJsonArray(check.children)) {
    const reasons = check.children.flatMap(checkReason);

    return check.combinator === 'any' ? [`none matched (${reasons.join('; ')})`] : reasons;
  }

  return [isString(check.reason) ? check.reason : 'failed'];
};

/** Lists why each failed check of an assertion metric failed, in check order. */
const failedCheckReasons = (metric: Pick<StoredMetricEvaluation, 'details'>): string[] => {
  const { details } = metric;

  if (!isJsonObject(details) || !isJsonArray(details.checks)) return [];

  return details.checks.flatMap(checkReason);
};

/** Reads what a metric command that failed printed. The runner keeps it already redacted. */
const metricStderr = ({ details }: Pick<StoredMetricEvaluation, 'details'>): string | undefined =>
  isJsonObject(details) && isString(details.stderr) ? details.stderr : undefined;

/**
 * Lists what a metric said about its result: the error with the useful line of its stderr, else
 * each failed check, else the rationale. Empty when it recorded only a score.
 */
const metricReasons = (metric: StoredMetricEvaluation): string[] => {
  if (metric.status === 'error')
    return [describeError(metric.error.kind, metric.error.message, metricStderr(metric))];

  const checks = failedCheckReasons(metric);

  if (checks.length > 0) return checks;

  return metric.rationale === undefined || metric.rationale.trim() === '' ? [] : [metric.rationale];
};

const describeMetric = (metric: StoredMetricEvaluation): string => {
  const why = metricReasons(metric).join(', ');

  if (metric.status === 'error') return `${metric.metricName} error: ${why}`;

  return `${metric.metricName} failed: ${why || `scored ${formatScore(metric.score)}`}`;
};

/** Lists what stopped the case from passing, with missing evidence ahead of failed checks. */
const describeMetrics = (
  expectedMetrics: readonly string[],
  metrics: readonly StoredMetricEvaluation[],
): string[] => {
  const names = metrics.map(({ metricName }) => metricName);
  const duplicates = new Set(names.filter((name, index) => names.indexOf(name) !== index));
  const expected = metrics.filter(({ metricName }) => expectedMetrics.includes(metricName));

  return [
    ...expected.flatMap((metric) => (metric.status === 'error' ? [describeMetric(metric)] : [])),
    ...expectedMetrics.flatMap((name) =>
      names.includes(name) ? [] : [`${name} did not evaluate`],
    ),
    ...[...duplicates].map((name) => `${name} evaluated more than once`),
    ...expected.flatMap((metric) =>
      metric.status === 'evaluated' && !metric.pass ? [describeMetric(metric)] : [],
    ),
  ];
};

/**
 * Names each story turn that did not pass. An errored turn ends its story, so it is the last one,
 * the stderr belongs to it, and it goes first.
 */
const describeTurns = (
  turns: readonly StoredStoryTurn[],
  { diagnostics, expectedMetrics }: CaseReasonEvidence,
): string[] =>
  turns
    .filter(({ verdict }) => verdict !== 'pass')
    .toSorted((left, right) => Number(right.verdict === 'error') - Number(left.verdict === 'error'))
    .map((turn) => {
      // The case names a turn's metrics `<turn index>:<metric>`.
      const prefix = `${turn.turn_index}:`;

      const why =
        'error' in turn
          ? describeError(
              turn.error.code ?? 'agent_error',
              turn.error.message,
              diagnostics.stderrExcerpt,
            )
          : describeMetrics(
              expectedMetrics.flatMap((name) =>
                name.startsWith(prefix) ? [name.slice(prefix.length)] : [],
              ),
              turn.metrics,
            ).join(', ');

      return `turn "${turn.turn_id}": ${why || turn.verdict}`;
    });

const describeCase = (evidence: CaseReasonEvidence): string => {
  const { stderrExcerpt, lifecycleError, storyTurns } = evidence.diagnostics;

  if (evidence.outcome === 'completed' && lifecycleError !== undefined)
    return `lifecycle: ${lifecycleError}`;

  const turns = storyTurns === undefined ? [] : describeTurns(storyTurns, evidence);

  if (turns.length > 0) return turns.join('; ');

  if (evidence.outcome !== 'completed')
    return describeError(evidence.errorCode, evidence.errorMessage, stderrExcerpt);

  const { error } = evidence.response;

  if (error !== undefined)
    return describeError(error.code ?? 'agent_error', error.message, stderrExcerpt);

  return describeMetrics(evidence.expectedMetrics, evidence.metrics).join('; ');
};

/**
 * Says in one bounded line why a case did not pass. It reads only stored evidence, which redaction
 * has already covered, so a reason cannot show a secret the record hides. Call it for a case whose
 * verdict is `fail` or `error`.
 */
const caseReason = (evidence: CaseReasonEvidence): string =>
  clip(toSingleLine(describeCase(evidence)), CASE_REASON_LIMIT) || UNKNOWN_REASON;

export { caseReason, failedCheckReasons, metricReasons, metricStderr, type CaseReasonEvidence };
