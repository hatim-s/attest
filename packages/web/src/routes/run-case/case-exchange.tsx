import type { JsonValue } from '@attest/contracts';
import { ValueBlock } from '../../components/values/value-block.js';
import { FailedChecks, PassedChecks, type CheckEvidence } from './case-checks.js';

/**
 * One request to the agent, what it answered, and the checks on that answer. A single-turn case
 * is one exchange. A story is a list of them, so its page can map this component over the turns.
 */
type Exchange = CheckEvidence & {
  input: JsonValue;
  output: { kind: 'value'; value: JsonValue } | { kind: 'none'; why: string };
};

/** One exchange, with whatever failed above the input and output it explains. */
const CaseExchange = ({ input, output, metrics, expectedMetrics }: Exchange) => (
  <>
    <FailedChecks metrics={metrics} expectedMetrics={expectedMetrics} />
    <div className="attest-io">
      <ValueBlock title="Input" value={input} />
      {/* The expected value goes here, as another ValueBlock, once a run saves it. The grid
          gives each block an equal column, so it needs no new styles. */}
      {output.kind === 'value' ? (
        <ValueBlock title="Output" value={output.value} />
      ) : (
        <section className="attest-value" aria-label="Output">
          <div className="attest-value-h">
            <h3>Output</h3>
          </div>
          <p className="attest-dim">{output.why}</p>
        </section>
      )}
    </div>
    <PassedChecks metrics={metrics} expectedMetrics={expectedMetrics} />
  </>
);

export { CaseExchange, type Exchange };
