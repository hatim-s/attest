import { TOOL_CALL_LIMIT, type Trace, type TraceSummary } from '@attest/contracts';
import { listToolSpans, toolName } from '@attest/core';

/**
 * Sizes a trace: its spans by kind, how many failed, the time from first start to last end, and the
 * tools it called.
 */
const summarizeTrace = ({ trace_id, spans }: Trace): TraceSummary => {
  const spansByKind: Record<string, number> = {};
  let start = Infinity;
  let end = -Infinity;

  for (const span of spans) {
    spansByKind[span.kind] = (spansByKind[span.kind] ?? 0) + 1;
    start = Math.min(start, Date.parse(span.start_time));
    end = Math.max(end, Date.parse(span.end_time));
  }

  const toolCalls = listToolSpans(spans).map(toolName);

  return {
    trace_id,
    span_count: spans.length,
    error_span_count: spans.filter(({ status }) => status.code === 'error').length,
    duration_ms: spans.length === 0 ? 0 : end - start,
    spans_by_kind: spansByKind,
    tool_calls: toolCalls.slice(0, TOOL_CALL_LIMIT),
    omitted_tool_calls: Math.max(0, toolCalls.length - TOOL_CALL_LIMIT),
  };
};

export { summarizeTrace };
