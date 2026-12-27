import type { EvalPassGateResult } from './event.js';

/** Renders one machine-readable gate decision for terminal output and JUnit. */
const formatPassGate = ({
  passed_cases,
  total_cases,
  recorded_cases,
  gate,
  verdict,
}: EvalPassGateResult): string => {
  const limits = [];

  if (gate.minimum_pass_rate !== undefined)
    limits.push(`${Number((gate.minimum_pass_rate * 100).toPrecision(12))}% minimum`);

  if (gate.maximum_failed_cases !== undefined)
    limits.push(
      `${gate.maximum_failed_cases} failure${gate.maximum_failed_cases === 1 ? '' : 's'} allowed`,
    );

  const status =
    verdict === 'not_evaluated'
      ? `not evaluated (${recorded_cases} of ${total_cases} recorded)`
      : verdict.toUpperCase();

  return `${passed_cases} of ${total_cases} passed, gate ${limits.join(', ')}: ${status}`;
};

export { formatPassGate };
