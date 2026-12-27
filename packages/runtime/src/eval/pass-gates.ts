import type { EvalPassGateResult, EvalRun } from '@attest/contracts';
import type { CaseVerdict } from '@attest/core';

type TestGates = NonNullable<EvalRun['effective_command']['resolved']['pass_gates']>;

/** Applies each selected test's gate and combines their verdicts into the run verdict. */
const evaluatePassGates = (
  cases: readonly { test_id: string; verdict: CaseVerdict }[],
  gates: TestGates = [],
) => {
  const totals = new Map<string, { passed: number; total: number }>();

  for (const testCase of cases) {
    const count = totals.get(testCase.test_id) ?? { passed: 0, total: 0 };
    count.total += 1;
    count.passed += Number(testCase.verdict === 'pass');
    totals.set(testCase.test_id, count);
  }

  const passGates: EvalPassGateResult[] = [];

  for (const { test_id, gate } of gates) {
    const count = totals.get(test_id);

    if (count === undefined) continue;
    const { passed, total } = count;
    const failed = total - passed;

    const passing =
      (gate.minimum_pass_rate === undefined || passed / total >= gate.minimum_pass_rate) &&
      (gate.maximum_failed_cases === undefined || failed <= gate.maximum_failed_cases) &&
      (gate.require_all_metrics !== true || failed === 0);

    const verdict = passing ? 'pass' : 'fail';
    const limits = [];

    if (gate.minimum_pass_rate !== undefined)
      limits.push(`${Number((gate.minimum_pass_rate * 100).toPrecision(12))}% minimum`);

    if (gate.maximum_failed_cases !== undefined)
      limits.push(`${gate.maximum_failed_cases} failures allowed`);

    if (gate.require_all_metrics) limits.push('all metrics must pass');

    if (limits.length === 0) continue;
    passGates.push({
      test_id,
      passed_cases: passed,
      total_cases: total,
      verdict,
      description: `${passed} of ${total} passed, gate ${limits.join(', ')}: ${verdict.toUpperCase()}`,
    });
    totals.delete(test_id);
  }

  const passed =
    passGates.every(({ verdict }) => verdict === 'pass') &&
    [...totals.values()].every(({ passed, total }) => passed === total);

  const verdict: EvalPassGateResult['verdict'] = passed ? 'pass' : 'fail';

  return { verdict, passGates };
};

export { evaluatePassGates };
