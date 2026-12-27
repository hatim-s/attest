import { ValueBlock } from '../../components/values/value-block.js';
import type { MarkedValue } from '../../components/values/compare-values.js';
import type { CaseOutput } from './case-output.js';

/** The agent's answer under a title, or the reason there is none. */
const OutputBlock = ({
  title,
  output,
  marked,
}: {
  title: string;
  output: CaseOutput;
  marked?: MarkedValue;
}) =>
  output.kind === 'value' ? (
    <ValueBlock title={title} value={output.value} marked={marked} />
  ) : (
    <section className="tasdiq-value" aria-label={title}>
      <div className="tasdiq-value-h">
        <h3>{title}</h3>
      </div>
      <p className="tasdiq-dim">{output.why}</p>
    </section>
  );

export { OutputBlock };
