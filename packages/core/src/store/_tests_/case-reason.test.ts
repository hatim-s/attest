import { describe, expect, it } from 'vitest';
import { AGENT_PROTOCOL, CASE_REASON_LIMIT, INPUT_EXCERPT_LIMIT } from '@attest/contracts';

import { caseReason, failedCheckReasons } from '../case-reason.js';
import { caseInputExcerpt } from '../case-input.js';
import { toFailingCaseList } from '../case-lists.js';
import { createMetricNamer } from '../metric-names.js';
import type { StoredMetricEvaluation } from '../types.js';

const completed = (
  metrics: StoredMetricEvaluation[],
  expectedMetrics = metrics.map(({ metricName }) => metricName),
) =>
  caseReason({
    outcome: 'completed',
    response: { output: 'x' },
    diagnostics: {},
    expectedMetrics,
    metrics,
  });

const crashed = (stderrExcerpt: string, errorMessage = 'CLI agent exited with code 1') =>
  caseReason({
    outcome: 'invocation_error',
    errorCode: 'nonzero_exit',
    errorMessage,
    diagnostics: { stderrExcerpt },
    expectedMetrics: ['answer'],
    metrics: [
      {
        metricName: 'answer',
        kind: 'assertion',
        status: 'error',
        error: { kind: 'skipped_no_output', message: 'No output.' },
      },
    ],
  });

const failedMetric = {
  metricName: 'exact',
  kind: 'assertion',
  status: 'evaluated',
  score: 0,
  pass: false,
  rationale: 'not equal',
} as const;

const storyTurn = (turn_index: number, turn_id: string) => ({
  turn_id,
  turn_index,
  artifacts: [],
  path: 'turn.json',
  started_at: '2026-01-01T00:00:00.000Z',
  duration_ms: 1,
});

const passedTurn = {
  ...storyTurn(0, 'first'),
  verdict: 'pass',
  ended_by: 'output',
  output: 'a',
  metrics: [],
} as const;

describe('caseReason', () => {
  it.each([
    [
      'Python',
      'Traceback (most recent call last):\n  File "agent.py", line 3, in <module>\n    raise KeyError("boom")\nKeyError: \'boom\'\n',
      "KeyError: 'boom'",
    ],
    [
      'Node.js',
      "file:///agent.js:1\nthrow new Error('boom')\n^\n\nError: boom\n    at file:///agent.js:1:7\n\nNode.js v24.14.1\n",
      'Error: boom',
    ],
    ['colored', '\u001b[31mError: boom\u001b[0m\n\n', 'Error: boom'],
  ])('names the error a %s crash printed', (_runtime, stderr, line) => {
    expect(crashed(stderr)).toBe(`nonzero_exit: CLI agent exited with code 1 (stderr: ${line})`);
  });

  it('keeps the stderr line when the error message is long', () => {
    const reason = crashed('Error: boom', 'm'.repeat(5000));

    expect(reason).toContain('(stderr: Error: boom)');
    expect(crashed('e'.repeat(5000), 'm'.repeat(5000))).toHaveLength(CASE_REASON_LIMIT);
  });

  it('names the error envelope of an agent that answered', () => {
    expect(
      caseReason({
        outcome: 'completed',
        response: { error: { message: 'no such order' } },
        diagnostics: {},
        expectedMetrics: ['answer'],
        metrics: [],
      }),
    ).toBe('agent_error: no such order');
  });

  it('names a hook failure around a completed agent call', () => {
    expect(
      caseReason({
        outcome: 'completed',
        response: { output: 'x' },
        diagnostics: { lifecycleError: 'after_agent hook failed' },
        expectedMetrics: [],
        metrics: [],
      }),
    ).toBe('lifecycle: after_agent hook failed');
  });

  it('prefers failed checks, then the rationale, then the score', () => {
    const metric = { kind: 'assertion', status: 'evaluated', score: 0.5, pass: false } as const;

    expect(
      completed([
        {
          ...metric,
          metricName: 'checks',
          rationale: 'half passed',
          details: { checks: [{ passed: true }, { passed: false, reason: 'missing name' }] },
        },
        { ...metric, metricName: 'judge', rationale: 'too long' },
        { ...metric, metricName: 'bare' },
        { ...metric, metricName: 'fine', pass: true },
      ]),
    ).toBe('checks failed: missing name; judge failed: too long; bare failed: scored 0.5');
  });

  it('puts metric errors and missing metrics before failed checks', () => {
    expect(
      completed(
        [
          { metricName: 'low', kind: 'judge', status: 'evaluated', score: 0, pass: false },
          {
            metricName: 'broken',
            kind: 'exec',
            status: 'error',
            error: { kind: 'nonzero_exit', message: 'exited with code 2' },
          },
        ],
        ['low', 'broken', 'absent'],
      ),
    ).toBe(
      'broken error: nonzero_exit: exited with code 2; absent did not evaluate; low failed: scored 0',
    );
  });

  it('names the error a crashed metric script printed', () => {
    expect(
      completed([
        {
          metricName: 'script',
          kind: 'exec',
          status: 'error',
          error: { kind: 'exec_nonzero_exit', message: 'Metric command exited with code 1.' },
          details: { stderr: "Traceback (most recent call last):\nKeyError: 'boom'\n" },
        },
      ]),
    ).toBe(
      "script error: exec_nonzero_exit: Metric command exited with code 1. (stderr: KeyError: 'boom')",
    );
  });
});

describe('caseReason of a story', () => {
  it('names the turn whose metric failed', () => {
    expect(
      caseReason({
        outcome: 'completed',
        response: { output: 'b' },
        diagnostics: {
          storyTurns: [
            passedTurn,
            {
              ...storyTurn(1, 'reason'),
              verdict: 'fail',
              ended_by: 'output',
              output: 'b',
              metrics: [failedMetric],
            },
          ],
        },
        expectedMetrics: ['1:exact'],
        metrics: [{ ...failedMetric, metricName: '1:exact' }],
      }),
    ).toBe('turn "reason": exact failed: not equal');
  });

  it('names the turn that errored before an earlier turn that only failed', () => {
    expect(
      caseReason({
        outcome: 'invocation_error',
        errorCode: 'nonzero_exit',
        errorMessage: 'exited with code 1',
        diagnostics: {
          stderrExcerpt: 'Error: boom',
          storyTurns: [
            { ...passedTurn, verdict: 'fail', metrics: [failedMetric] },
            {
              ...storyTurn(1, 'reason'),
              verdict: 'error',
              ended_by: 'agent_error',
              error: { code: 'nonzero_exit', message: 'exited with code 1' },
              metrics: [],
            },
          ],
        },
        expectedMetrics: ['0:exact'],
        metrics: [{ ...failedMetric, metricName: '0:exact' }],
      }),
    ).toBe(
      'turn "reason": nonzero_exit: exited with code 1 (stderr: Error: boom); turn "first": exact failed: not equal',
    );
  });
});

describe('createMetricNamer', () => {
  it('takes the turn from the stored turns and leaves other names whole', () => {
    const story = createMetricNamer([{ ...passedTurn, metrics: [failedMetric] }]);

    expect(story('0:exact')).toEqual({ metric_id: 'exact', turn_id: 'first' });
    // The next turn failed after its grading, so it was never stored.
    expect(story('1:exact')).toEqual({ metric_id: 'exact' });
    expect(createMetricNamer(undefined)('0:exact')).toEqual({ metric_id: '0:exact' });
  });
});

describe('caseInputExcerpt', () => {
  const request = {
    protocol: AGENT_PROTOCOL,
    run_id: 'run',
    case_id: 'case',
    input: { question: 'a\nb' },
  };

  it('prints structured input on one line and cuts a long one', () => {
    expect(caseInputExcerpt({ diagnostics: {}, request })).toBe('{"question":"a\\nb"}');
    expect(
      caseInputExcerpt({ diagnostics: {}, request: { ...request, input: 'x'.repeat(5000) } }),
    ).toHaveLength(INPUT_EXCERPT_LIMIT);
    expect(caseInputExcerpt({ diagnostics: {}, request: null })).toBeUndefined();
  });

  it('shows the turn of a story that did not pass', () => {
    const wrong = {
      ...storyTurn(1, 'reason'),
      verdict: 'fail',
      ended_by: 'output',
      output: 'b',
      input: 'Why?',
      metrics: [failedMetric],
    } as const;

    expect(
      caseInputExcerpt({
        diagnostics: { storyTurns: [{ ...passedTurn, input: 'Hello' }, wrong] },
        request,
      }),
    ).toBe('Why?');
  });
});

describe('toFailingCaseList', () => {
  const failing = (count: number, reason: string, metricCount = 0) =>
    toFailingCaseList(
      Array.from({ length: count }, (_, index) => ({
        test_id: 't',
        case_id: `c-${index}`,
        configured_index: index,
        verdict: 'fail',
        metrics: Array.from({ length: metricCount }, (_unused, metric) => ({
          metric_id: `metric-${metric}`,
          status: 'evaluated',
          score: 0,
          pass: false,
        })),
        reason,
      })),
    );

  it('caps the count and says how many it left out', () => {
    const list = failing(50, 'wrong');

    expect(list.failing_cases.map(({ case_id }) => case_id).slice(0, 2)).toEqual(['c-0', 'c-1']);
    expect(list.failing_cases).toHaveLength(20);
    expect(list.omitted_failing_cases).toBe(30);
  });

  it('sorts the cases, skips passing ones and counts one that has no reason', () => {
    const finished = { test_id: 't', reason: 'wrong' } as const;

    const list = toFailingCaseList([
      { ...finished, case_id: 'last', configured_index: 3, verdict: 'fail' },
      { ...finished, case_id: 'passed', configured_index: 0, verdict: 'pass' },
      { ...finished, case_id: 'first', configured_index: 1, verdict: 'error' },
      { ...finished, case_id: 'silent', configured_index: 2, verdict: 'error', reason: undefined },
    ]);

    expect(list.failing_cases.map(({ case_id }) => case_id)).toEqual(['first', 'last']);
    expect(list.omitted_failing_cases).toBe(1);
  });

  it('drops the scores before it drops a case', () => {
    expect(failing(2, 'wrong', 3).failing_cases[0]?.metrics).toHaveLength(3);

    const crowded = failing(20, 'wrong', 60);
    expect(crowded).toMatchObject({ omitted_failing_cases: 0 });
    expect(crowded.failing_cases[0]).not.toHaveProperty('metrics');
  });

  it('stays under half an event when reasons need several bytes per character', () => {
    const list = failing(20, '界'.repeat(CASE_REASON_LIMIT));

    expect(Buffer.byteLength(JSON.stringify(list.failing_cases))).toBeLessThan(8 * 1024 + 32);
    expect(list.failing_cases.length + list.omitted_failing_cases).toBe(20);
    expect(list.omitted_failing_cases).toBeGreaterThan(0);
  });
});

describe('assertion explanations', () => {
  it('truncates values without splitting escaped control characters', () => {
    const [reason] = failedCheckReasons({
      details: {
        checks: [
          {
            passed: false,
            comparison: {
              operator: 'equals',
              path: '$.output',
              actual: 'ok',
              expected: 'x'.repeat(53) + '\u0001tail',
            },
          },
        ],
      },
    });

    expect(reason).toBe(`expected "${'x'.repeat(53)}...", got "ok"`);
  });

  it('explains contains and a forbidden match inside a failed any', () => {
    expect(
      failedCheckReasons({
        details: {
          checks: [
            {
              passed: false,
              combinator: 'any',
              children: [
                {
                  passed: false,
                  comparison: {
                    operator: 'contains',
                    path: '$.output.text',
                    actual: 'later',
                    expected: 'days',
                  },
                },
                { passed: false, match: { equals: { path: '$.output.status', value: 'pending' } } },
              ],
            },
          ],
        },
      }),
    ).toEqual([
      'none matched (at $.output.text: "later" does not contain "days"; forbidden match: $.output.status equals "pending")',
    ]);
  });
});
