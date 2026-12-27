import { expect, it } from 'vitest';
import { evaluatePassGates } from '../pass-gates.js';

it('applies both limits and accepts a rate exactly at the threshold', () => {
  const cases = Array.from({ length: 125 }, (_, index) => ({
    test_id: 'smoke',
    verdict: index < 9 ? ('pass' as const) : ('fail' as const),
  }));

  const input = { cases, selected: cases, completed: true };

  expect(evaluatePassGates(input).verdict).toBe('fail');
  expect(
    evaluatePassGates({
      ...input,
      gates: [{ test_id: 'smoke', gate: { minimum_pass_rate: 0.072, maximum_failed_cases: 116 } }],
    }),
  ).toMatchObject({
    verdict: 'pass',
    passGates: [{ total_cases: 125, recorded_cases: 125, passed_cases: 9, verdict: 'pass' }],
  });
  expect(
    evaluatePassGates({
      ...input,
      gates: [{ test_id: 'smoke', gate: { minimum_pass_rate: 0.072, maximum_failed_cases: 115 } }],
    }).verdict,
  ).toBe('fail');
});

it('reports gates as not evaluated for incomplete or interrupted runs', () => {
  const cases = [{ test_id: 'smoke', verdict: 'pass' }] as const;
  const gates = [{ test_id: 'smoke', gate: { minimum_pass_rate: 0.5 } }];

  for (const completed of [false, true]) {
    expect(
      evaluatePassGates({ cases, gates, completed, selected: [...cases, ...cases] }),
    ).toMatchObject({
      verdict: 'fail',
      passGates: [{ verdict: 'not_evaluated', recorded_cases: 1, total_cases: 2 }],
    });
  }

  expect(
    evaluatePassGates({ cases, gates, completed: false, selected: cases }).passGates[0]?.verdict,
  ).toBe('not_evaluated');
});
