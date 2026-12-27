import { describe, expect, it } from 'vitest';

import type { Trace } from '@attest/contracts';

import type { JudgeRequest } from '../judge-client.js';
import { buildJudgePrompt, summarizeTraceForJudge } from '../rubric-prompt.js';

const request: JudgeRequest = {
  model: 'anthropic/claude-sonnet-5',
  rubric: 'Score 1 only when the output exactly matches expected.\nKeep this line verbatim.',
  document: {
    input: { question: 'Capital of France?' },
    output: { answer: 'Paris' },
    expected: { answer: 'Paris' },
    traceSummary: 'llm answer ok (12ms)',
  },
};

/** Creates a trace with predictable durations while avoiding payload evidence. */
const createTrace = (spanCount: number): Trace => ({
  schema: 'attest.trace',
  trace_id: 'trace-1',
  spans: Array.from({ length: spanCount }, (_, index) => ({
    span_id: `span-${index}`,
    parent_span_id: null,
    name: `operation-${index}`,
    kind: index % 2 === 0 ? 'llm' : 'tool',
    start_time: '2026-08-06T00:00:00.000Z',
    end_time: '2026-08-06T00:00:00.010Z',
    status: { code: index % 3 === 0 ? 'error' : 'ok' },
    input: { secret: `input-${index}` },
    output: { secret: `output-${index}` },
  })),
});

describe('buildJudgePrompt', () => {
  it('adds prior turns to the judge prompt after the case-local evidence', () => {
    const ordinary = buildJudgePrompt(request);

    const prompt = buildJudgePrompt({
      ...request,
      document: {
        ...request.document,
        history: [{ turn_id: 'first', input: { question: 'Which country?' }, output: 'France' }],
      },
    });

    expect(prompt.system).toBe(ordinary.system);
    expect(ordinary.user).not.toContain('Conversation so far');
    expect(prompt.user).toContain('Conversation so far:\n');
    expect(prompt.user).toContain('"output": "France"');
    expect(prompt.user).toContain('"turn_id": "first"');
  });

  it('uses valid JSON null blocks for absent optional document fields', () => {
    const prompt = buildJudgePrompt({
      ...request,
      document: { input: {}, output: undefined, expected: undefined, traceSummary: undefined },
    });

    expect(prompt.user.match(/```json\nnull\n```/g)).toHaveLength(2);
    expect(prompt.user).not.toContain('Trace summary:');
  });
});

describe('summarizeTraceForJudge', () => {
  it('returns no summary when a trace is absent or empty', () => {
    expect(summarizeTraceForJudge(null)).toBeUndefined();
    expect(summarizeTraceForJudge(createTrace(0))).toBeUndefined();
  });

  it('caps output at 50 shape-only span lines', () => {
    const summary = summarizeTraceForJudge(createTrace(55));
    const lines = summary?.split('\n') ?? [];

    expect(lines).toHaveLength(50);
    expect(lines[0]).toBe('llm operation-0 error (10ms)');
    expect(lines[49]).toBe('tool operation-49 ok (10ms)');
    expect(summary).not.toContain('secret');
    expect(summary).not.toContain('operation-50');
  });
});
