import { useMemo } from 'react';
import { ValueBlock } from '../../components/values/value-block.js';
import { compareValues, type ValueComparison } from '../../components/values/compare-values.js';
import { FailedChecks, PassedChecks } from './case-checks.js';
import type { Exchange } from './exchange.js';
import { OutputBlock } from './output-block.js';

const COMPARISON_WORDS = {
  redacted: 'Part of these values was redacted, so they cannot be compared here.',
  unlike: 'The output and the expected value are too different to mark.',
  same: 'The output is the same as the expected value.',
  spacing: 'The output and the expected value differ only in spaces or line breaks.',
  differs: 'The marks show where the output and the expected value differ.',
} as const satisfies Record<ValueComparison['kind'], string>;

/**
 * One exchange, with whatever failed above the input and output it explains. A single-turn case
 * is one of them and a story is a list. With an expected value, the output and that value share
 * a row, and the parts that differ are marked.
 */
const CaseExchange = ({
  input,
  output,
  error,
  expected,
  metrics,
  expectedMetrics,
  compared = true,
}: Exchange & {
  /** False while the exchange is folded away, so a long story does not compare every turn at once. */
  compared?: boolean;
}) => {
  const answer = compared && output?.kind === 'value' ? output.value : undefined;

  const comparison = useMemo(
    () =>
      answer === undefined || expected === undefined ? undefined : compareValues(answer, expected),
    [answer, expected],
  );

  const marked = comparison !== undefined && 'left' in comparison ? comparison : undefined;

  return (
    <>
      <FailedChecks metrics={metrics} expectedMetrics={expectedMetrics} />
      <div className="tasdiq-io" data-expected={expected !== undefined}>
        <OutputBlock title="Input" output={input} />
        {error !== undefined && (
          <div className={`tasdiq-error-value${output === undefined ? '' : ' tasdiq-io-row'}`}>
            <ValueBlock title="Error" value={error} format="log" />
          </div>
        )}
        {output !== undefined && (
          <OutputBlock title="Output" output={output} marked={marked?.left} />
        )}
        {expected !== undefined && (
          <ValueBlock title="Expected" value={expected} marked={marked?.right} />
        )}
        {comparison !== undefined && (
          <p className="tasdiq-dim tasdiq-io-note">{COMPARISON_WORDS[comparison.kind]}</p>
        )}
      </div>
      <PassedChecks metrics={metrics} expectedMetrics={expectedMetrics} />
    </>
  );
};

export { CaseExchange };
