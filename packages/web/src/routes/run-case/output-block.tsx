import { ValueBlock } from '../../components/values/value-block.js';
import type { CaseOutput } from './case-output.js';

/** The agent's answer under a title, or the reason there is none. */
const OutputBlock = ({ title, output }: { title: string; output: CaseOutput }) =>
  output.kind === 'value' ? (
    <ValueBlock title={title} value={output.value} />
  ) : (
    <section className="attest-value" aria-label={title}>
      <div className="attest-value-h">
        <h3>{title}</h3>
      </div>
      <p className="attest-dim">{output.why}</p>
    </section>
  );

export { OutputBlock };
