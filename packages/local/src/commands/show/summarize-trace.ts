import type { Trace, TraceSummary } from '@attest/contracts';

/** Sizes a trace: its spans by kind, how many failed, and the time from first start to last end. */
const summarizeTrace = ({ trace_id, spans }: Trace): TraceSummary => {
  const spansByKind: Record<string, number> = {};
  let start = Infinity;
  let end = -Infinity;

  for (const span of spans) {
    spansByKind[span.kind] = (spansByKind[span.kind] ?? 0) + 1;
    start = Math.min(start, Date.parse(span.start_time));
    end = Math.max(end, Date.parse(span.end_time));
  }

  return {
    trace_id,
    span_count: spans.length,
    error_span_count: spans.filter(({ status }) => status.code === 'error').length,
    duration_ms: spans.length === 0 ? 0 : end - start,
    spans_by_kind: spansByKind,
  };
};

export { summarizeTrace };
