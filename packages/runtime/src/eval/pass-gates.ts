import type { EvalPassGateResult, EvalRun } from '@tasdiq/contracts';
import type { CaseVerdict } from '@tasdiq/core';

type Grading = {
  cases: readonly { test_id: string; verdict: CaseVerdict }[];
  selected: readonly { test_id: string }[];
  gates?: EvalRun['effective_command']['resolved']['pass_gates'];
  completed: boolean;
};

/** Applies gates only to complete test results from a completed run. */
const evaluatePassGates = ({ cases, selected, gates = [], completed }: Grading) => {
  const totals = new Map<string, { passed: number; recorded: number; total: number }>();

  for (const { test_id } of selected) {
    const count = totals.get(test_id) ?? { passed: 0, recorded: 0, total: 0 };
    count.total += 1;
    totals.set(test_id, count);
  }

  for (const { test_id, verdict } of cases) {
    const count = totals.get(test_id);

    if (count === undefined) continue;
    count.recorded += 1;
    count.passed += Number(verdict === 'pass');
  }

  const passGates: EvalPassGateResult[] = [];

  for (const { test_id, gate } of gates) {
    const count = totals.get(test_id);

    if (count === undefined || Object.keys(gate).length === 0) continue;
    const { passed, total, recorded } = count;

    const passing =
      (gate.minimum_pass_rate === undefined || passed / total >= gate.minimum_pass_rate) &&
      (gate.maximum_failed_cases === undefined || total - passed <= gate.maximum_failed_cases);

    passGates.push({
      test_id,
      gate,
      passed_cases: passed,
      recorded_cases: recorded,
      total_cases: total,
      verdict: !completed || recorded !== total ? 'not_evaluated' : passing ? 'pass' : 'fail',
    });
    totals.delete(test_id);
  }

  const passed =
    passGates.every(({ verdict }) => verdict === 'pass') &&
    [...totals.values()].every(({ passed, total }) => passed === total);

  const verdict: 'pass' | 'fail' = passed ? 'pass' : 'fail';

  return { verdict, passGates };
};

export { evaluatePassGates };
