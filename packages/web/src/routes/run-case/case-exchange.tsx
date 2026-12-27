import type { JsonValue } from '@attest/contracts';
import { ValueBlock } from '../../components/values/value-block.js';
import type { CaseOutput } from './case-output.js';
import { OutputBlock } from './output-block.js';
import { FailedChecks, PassedChecks, type CheckEvidence } from './case-checks.js';

/**
 * One request to the agent, what it answered, and the checks on that answer. A single-turn case
 * is one exchange. A story is a list of them, so its page can map this component over the turns.
 */
type Exchange = CheckEvidence & {
  input: JsonValue;
  output: CaseOutput;
};

/** One exchange, with whatever failed above the input and output it explains. */
const CaseExchange = ({ input, output, metrics, expectedMetrics }: Exchange) => (
  <>
    <FailedChecks metrics={metrics} expectedMetrics={expectedMetrics} />
    <div className="attest-io">
      <ValueBlock title="Input" value={input} />
      {/* The expected value goes here, as another ValueBlock, once a run saves it. The grid
          gives each block an equal column, so it needs no new styles. */}
      <OutputBlock title="Output" output={output} />
    </div>
    <PassedChecks metrics={metrics} expectedMetrics={expectedMetrics} />
  </>
);

export { CaseExchange, type Exchange };
