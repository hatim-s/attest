import { isDeepStrictEqual } from 'node:util';

import type { Span, SpanFilter, Trace } from '@attest/contracts';

import type { CheckEvaluation, LeafCheck } from './leaf-check.js';

/** Orders spans by start instant, keeping document order for equal or unparseable timestamps. */
const orderSpans = (spans: readonly Span[]): Span[] =>
  spans
    .map((span, index) => ({ span, index, startedAt: Date.parse(span.start_time) }))
    .sort((left, right) => {
      const difference = left.startedAt - right.startedAt;

      return difference === 0 || Number.isNaN(difference) ? left.index - right.index : difference;
    })
    .map(({ span }) => span);

/** Most names one failure lists, so a long trace still gives one readable line. */
const NAME_LIMIT = 10;

/** Joins names for a failure message and counts the ones it leaves out. */
const listNames = (names: readonly string[]): string => {
  if (names.length === 0) return 'none';
  const omitted = names.length - NAME_LIMIT;

  return `${names.slice(0, NAME_LIMIT).join(', ')}${omitted > 0 ? ` and ${omitted} more` : ''}`;
};

/** Applies stable span fields and partial exact attribute matching. */
const spanMatchesFilter = (span: Span, filter: SpanFilter): boolean =>
  (filter.kind === undefined || span.kind === filter.kind) &&
  (filter.name === undefined || span.name === filter.name) &&
  (filter.status === undefined || span.status.code === filter.status) &&
  (filter.attributes === undefined ||
    Object.entries(filter.attributes).every(([name, value]) =>
      isDeepStrictEqual(span.attributes?.[name], value),
    ));

/** Evaluates a declarative span filter, exact count, and chronological name sequence. */
const evaluateSpansCheck = (check: LeafCheck<'spans'>, trace: Trace | null): CheckEvaluation => {
  if (trace === null) return { passed: false, reason: 'no valid trace was recorded' };

  const candidates = orderSpans(trace.spans).filter(
    (span) => check.filter === undefined || spanMatchesFilter(span, check.filter),
  );

  if (
    check.filter !== undefined &&
    check.count === undefined &&
    check.order === undefined &&
    candidates.length === 0
  ) {
    return { passed: false, reason: 'no spans matched the filter' };
  }

  if (check.count !== undefined && candidates.length !== check.count) {
    return {
      passed: false,
      reason: `expected ${check.count} matching spans but found ${candidates.length}`,
    };
  }

  const names = candidates.map((span) => span.name);

  if (check.order !== undefined && !isDeepStrictEqual(names, check.order)) {
    return {
      passed: false,
      reason: `expected span order ${listNames(check.order)}; got ${listNames(names)}`,
    };
  }

  return { passed: true };
};

export { evaluateSpansCheck, listNames, orderSpans };
