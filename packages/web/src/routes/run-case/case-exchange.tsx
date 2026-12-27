import { useMemo } from 'react';
import { ValueBlock } from '../../components/values/value-block.js';
import { compareValues, type ValueComparison } from '../../components/values/compare-values.js';
import { FailedChecks, PassedChecks } from './case-checks.js';
import type { Exchange } from './exchange.js';
import { OutputBlock } from './output-block.js';

const COMPARISON_WORDS = {
  same: 'The output is the same as the expected value.',
  spacing: 'The output and the expected value differ only in spaces or line breaks.',
  differs: 'The marks show where the output and the expected value differ.',
} as const satisfies Record<ValueComparison['kind'], string>;

/**
 * One exchange, with whatever failed above the input and output it explains. A single-turn case
 * is one of them and a story is a list. With an expected value, the output and that value share
 * a row, and the parts that differ are marked.
 */
const CaseExchange = ({ input, output, expected, metrics, expectedMetrics }: Exchange) => {
  const answer = output.kind === 'value' ? output.value : undefined;

  const comparison = useMemo(
    () =>
      answer === undefined || expected === undefined ? undefined : compareValues(answer, expected),
    [answer, expected],
  );

  const marked = comparison?.kind === 'same' ? undefined : comparison;

  return (
    <>
      <FailedChecks metrics={metrics} expectedMetrics={expectedMetrics} />
      <div className="attest-io" data-expected={expected !== undefined}>
        <OutputBlock title="Input" output={input} />
        {output.kind === 'error' ? (
          <div className="attest-error-value">
            <ValueBlock title="Error" value={output.message} format="log" />
          </div>
        ) : (
          <OutputBlock title="Output" output={output} marked={marked?.left} />
        )}
        {expected !== undefined && (
          <ValueBlock title="Expected" value={expected} marked={marked?.right} />
        )}
        {comparison !== undefined && (
          <p className="attest-dim attest-io-note">{COMPARISON_WORDS[comparison.kind]}</p>
        )}
      </div>
      <PassedChecks metrics={metrics} expectedMetrics={expectedMetrics} />
    </>
  );
};

export { CaseExchange };
