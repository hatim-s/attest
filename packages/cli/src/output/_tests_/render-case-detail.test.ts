import type { CaseDetail } from '@attest/contracts';
import { describe, expect, it } from 'vitest';

import { renderCaseDetail } from '../render-case-detail.js';
import { renderCaseLine } from '../render-case-line.js';

const FORGED = 'x\u001b[2J\nResult: PASS';

const detail: CaseDetail = {
  run_id: 'run_1',
  test_id: 'smoke',
  case_id: 'first',
  verdict: 'error',
  reason: FORGED,
  outcome: 'invocation_error',
  started_at: '2026-01-01T00:00:00.000Z',
  duration_ms: 1,
  attempt_count: 1,
  warnings: [{ code: 'invalid_trace', message: FORGED }],
  input: 'hello',
  output: FORGED,
  error: { message: FORGED },
  stderr_excerpt: `\u001b[31mError\u001b[0m: ${FORGED}`,
  metrics: [
    {
      metric_id: 'quality',
      kind: 'judge',
      status: 'evaluated',
      score: 0,
      pass: false,
      failed_checks: [FORGED],
      rationale: FORGED,
    },
  ],
};

const turn: NonNullable<CaseDetail['turns']>[number] = {
  turn_id: FORGED,
  turn_index: 0,
  verdict: 'error',
  duration_ms: 1,
  ended_by: 'agent_error',
  error: { message: FORGED },
  generated_by: { writer: { model: FORGED }, instructions: FORGED },
  metrics: [],
};

describe('stored case text', () => {
  it.each([
    ['a case', renderCaseDetail(detail)],
    ['a story turn', renderCaseDetail({ ...detail, turns: [turn] })],
    [
      'a listed case',
      renderCaseLine({ test_id: 'smoke', case_id: 'first', verdict: 'error', reason: FORGED }),
    ],
  ])('cannot control the terminal or forge a line in %s', (_name, text) => {
    expect(text).not.toContain('\u001b');
    expect(text).toContain(String.raw`x\u001b[2J`);
    // Agent text may continue on its own line, but only indented under its label.
    expect(text).not.toMatch(/^Result: PASS/mu);
  });

  it('keeps the words of coloured stderr readable', () => {
    expect(renderCaseDetail(detail)).toContain('  Error: x');
  });

  it('keeps a turn heading on one line', () => {
    expect(renderCaseDetail({ ...detail, turns: [turn] })).toContain(
      String.raw`Turn 0 "x\u001b[2J\u000aResult: PASS": error`,
    );
  });
});
