import { expect, it } from 'vitest';
import { evaluatePassGates } from '../pass-gates.js';

it('applies every configured limit independently for each test', () => {
  const cases = [
    { test_id: 'smoke', verdict: 'pass' },
    { test_id: 'smoke', verdict: 'fail' },
    { test_id: 'smoke', verdict: 'error' },
    { test_id: 'strict', verdict: 'pass' },
  ] as const;

  expect(evaluatePassGates(cases).verdict).toBe('fail');
  expect(
    evaluatePassGates(cases, [
      { test_id: 'smoke', gate: { minimum_pass_rate: 0.3, maximum_failed_cases: 2 } },
    ]),
  ).toMatchObject({
    verdict: 'pass',
    passGates: [{ test_id: 'smoke', passed_cases: 1, total_cases: 3, verdict: 'pass' }],
  });
  expect(
    evaluatePassGates(cases, [
      { test_id: 'smoke', gate: { minimum_pass_rate: 0.3, maximum_failed_cases: 1 } },
    ]).verdict,
  ).toBe('fail');
});
