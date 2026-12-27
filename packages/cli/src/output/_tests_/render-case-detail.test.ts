import type { CaseDetail } from '@tasdiq/contracts';
import { describe, expect, it } from 'vitest';

import { renderCaseDetail } from '../render-case-detail.js';
import { renderCaseLine } from '../render-case-line.js';

type Turn = NonNullable<CaseDetail['turns']>[number];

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

const turn: Turn = {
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

describe('a story', () => {
  const generated_by = { writer: { agent_id: 'customer' }, instructions: 'Ask again' };

  const asking = (...ids: string[]): Turn['metrics'][number] => ({
    metric_id: 'tone',
    kind: 'exec',
    status: 'evaluated',
    score: 0,
    pass: false,
    failed_checks: [],
    corrections: ids.map((id) => ({ id, instruction: `Fix ${id}` })),
  });

  const first: Turn = {
    turn_id: 'first',
    turn_index: 0,
    verdict: 'fail',
    duration_ms: 1,
    ended_by: 'output',
    input: 'Hello',
    expected: '30 days',
    output: '14 days',
    metrics: [asking('eta', 'eta')],
  };

  const lines = (...turns: Turn[]) =>
    renderCaseDetail({ ...detail, outcome: 'completed', turns }).split('\n');

  it('does not credit a writer that failed with the turn', () => {
    const text = lines(first, {
      ...turn,
      turn_index: 1,
      ended_by: 'writer_error',
      generated_by,
    });

    expect(text).toContain('  Instructions for agent customer:');
    expect(text.join('\n')).not.toContain('Written by');
    expect(lines(first, { ...turn, turn_index: 1, generated_by })).toContain(
      '  Written by agent customer from:',
    );
  });

  it('prints the output before the expected value, and where corrections went', () => {
    const text = lines(first, { ...first, turn_id: 'again', turn_index: 1 });

    expect(text.indexOf('  Output:')).toBeGreaterThan(text.indexOf('  Input:'));
    expect(text.indexOf('  Expected:')).toBeGreaterThan(text.indexOf('  Output:'));
    expect(text).toContain('  Corrections: Added to the input text of turn 1 "again".');
    expect(text).toContain(
      '    eta asked by tone was not sent, because an earlier one has the same id.',
    );
    expect(text).toContain('  Corrections: Not sent, because no later turn ran.');
  });

  it('says where the story stopped, and shows what the agent answered before a hook failed', () => {
    const text = lines(first, {
      ...first,
      turn_id: 'broken',
      turn_index: 1,
      verdict: 'error',
      ended_by: 'hook_error',
      error: { code: 'case_runner_failed', message: 'Hook exited with code 7.' },
      metrics: [],
    });

    expect(text).toContain(
      'The story stopped at turn 1 "broken", because a hook failed. Any turns planned after it did not run.',
    );
    expect(text).toContain('    case_runner_failed: Hook exited with code 7.');
    expect(text.filter((line) => line === '  Output:')).toHaveLength(2);
  });

  it('gives the reason of an interrupted run, whose last turn had no error', () => {
    const message = 'The run was interrupted before the story finished.';

    expect(renderCaseDetail({ ...detail, error: { message }, turns: [first] })).toContain(
      `The story stopped after turn 0 "first". ${message}`,
    );
  });
});
