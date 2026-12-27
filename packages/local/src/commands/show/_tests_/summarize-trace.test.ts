import type { Span } from '@tasdiq/contracts';
import { expect, it } from 'vitest';

import { summarizeTrace } from '../summarize-trace.js';

const toolSpan = (second: number, name: string, toolName?: string): Span => ({
  span_id: `span-${second}`,
  parent_span_id: null,
  name,
  kind: 'tool',
  start_time: `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`,
  end_time: `2026-01-01T00:00:${String(second).padStart(2, '0')}.500Z`,
  status: { code: 'ok' },
  attributes: toolName === undefined ? {} : { 'gen_ai.tool.name': toolName },
});

it('names the tools in the order they started and counts the ones it leaves out', () => {
  const spans = [
    toolSpan(2, 'refund'),
    toolSpan(1, 'execute_tool', 'search'),
    ...Array.from({ length: 20 }, (_, index) => toolSpan(index + 3, 'lookup')),
  ];

  const summary = summarizeTrace({ schema: 'tasdiq.trace', trace_id: 'trace', spans });

  expect(summary.tool_calls).toHaveLength(20);
  expect(summary.tool_calls.slice(0, 3)).toEqual(['search', 'refund', 'lookup']);
  expect(summary).toMatchObject({ omitted_tool_calls: 2, spans_by_kind: { tool: 22 } });
});
