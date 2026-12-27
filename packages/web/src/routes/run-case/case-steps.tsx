import { useMemo, useState } from 'react';
import { createTraceWaterfall, type CaseTrace } from '../../components/traces/trace-waterfall.js';
import { ValueBlock } from '../../components/values/value-block.js';
import { formatDuration } from '../../lib/format.js';

/**
 * The case's trace as steps: name, duration and a bar on one timeline. Only an error gets a
 * status word. Each step opens to its kind, start, attributes, input and output; failed steps
 * start open, and one toggle opens or closes them all.
 */
const CaseSteps = ({ trace }: { trace: CaseTrace }) => {
  const layout = useMemo(() => createTraceWaterfall(trace), [trace]);
  const [open, setOpen] = useState<ReadonlyMap<string, boolean>>(new Map());

  if (layout.rows.length === 0) return <p className="tasdiq-dim">No steps recorded.</p>;

  const isOpen = (spanId: string, status: string) => open.get(spanId) ?? status === 'error';
  const allOpen = layout.rows.every((row) => isOpen(row.spanId, row.status));

  return (
    <>
      <div className="tasdiq-steps-tools">
        <span className="tasdiq-dim">
          {layout.rows.length} spans, {formatDuration(layout.durationMs)}
        </span>
        <button
          type="button"
          className="tasdiq-mini-btn"
          onClick={() => setOpen(new Map(layout.rows.map((row) => [row.spanId, !allOpen])))}
        >
          {allOpen ? 'Collapse all' : 'Expand all'}
        </button>
      </div>
      <ul className="tasdiq-steps" aria-label="Steps of this case">
        {layout.rows.map((row) => {
          const expanded = isOpen(row.spanId, row.status);

          return (
            <li key={row.spanId} data-status={row.status}>
              <div className="tasdiq-step-row">
                <button
                  type="button"
                  className="tasdiq-step-btn"
                  aria-expanded={expanded}
                  style={{ paddingLeft: Math.min(row.depth, 6) * 16 }}
                  onClick={() => setOpen(new Map(open).set(row.spanId, !expanded))}
                >
                  <i className="tasdiq-caret" aria-hidden="true" />
                  <code>{row.name}</code>
                  {row.status === 'error' && <span className="tasdiq-hot">Error</span>}
                </button>
                <span className="tasdiq-num">{formatDuration(row.durationMs)}</span>
                <span className="tasdiq-step-tl" aria-hidden="true">
                  <i style={{ left: `${row.offsetPercent}%`, width: `${row.widthPercent}%` }} />
                </span>
              </div>
              {expanded && (
                <div className="tasdiq-step-detail">
                  {row.span.status.message !== undefined && (
                    <p className={row.status === 'error' ? 'tasdiq-hot' : undefined}>
                      {row.span.status.message}
                    </p>
                  )}
                  <dl className="tasdiq-attrs">
                    <div>
                      <dt>kind</dt>
                      <dd>{row.kind}</dd>
                    </div>
                    <div>
                      <dt>start</dt>
                      <dd>+{formatDuration(row.startTime - layout.startTime)}</dd>
                    </div>
                    {Object.entries(row.span.attributes ?? {}).map(([key, value]) => (
                      <div key={key}>
                        <dt>{key}</dt>
                        <dd>{String(value)}</dd>
                      </div>
                    ))}
                  </dl>
                  {row.span.input !== undefined && (
                    <ValueBlock title="Step input" value={row.span.input} />
                  )}
                  {row.span.output !== undefined && (
                    <ValueBlock title="Step output" value={row.span.output} />
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
};

export { CaseSteps };
