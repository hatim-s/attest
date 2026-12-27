import { Link } from '@tanstack/react-router';
import type { EvalSlice } from '@tasdiq/core/records';
import { RunLifecycle } from '../../components/marks/run-lifecycle.js';
import { ProportionMeter } from '../../components/meters/proportion-meter.js';
import { formatStarted, shortRunId } from '../../lib/format.js';
import { ROW_LINK, rowLinkProps } from '../../lib/row-link.js';

type EvalRunsTableProps = {
  projectKey: string;
  suiteName: string;
  runs: readonly EvalSlice[];
  /** Reads the hovered or focused row out in the chart above; undefined when none is. */
  onInspect: (runId: string | undefined) => void;
};

/**
 * One row per run of the eval, newest first. Rows use counts only: the meter shows proportions
 * and never implies which case failed. Lifecycle shows only when a planned case has no result.
 */
const EvalRunsTable = ({ projectKey, suiteName, runs, onInspect }: EvalRunsTableProps) => (
  <table className="tasdiq-table">
    <caption className="tasdiq-sr-only">Runs of {suiteName}, newest first</caption>
    <thead>
      <tr>
        <th scope="col">Run</th>
        <th scope="col">Cases</th>
        <th scope="col" className="tasdiq-num">
          Did not pass
        </th>
        <th scope="col" className="tasdiq-hide-narrow">
          Started
        </th>
      </tr>
    </thead>
    <tbody onPointerLeave={() => onInspect(undefined)}>
      {runs.map((slice) => {
        const failed = slice.counts.failed + slice.counts.errored;

        return (
          <tr
            key={slice.runId}
            {...rowLinkProps}
            // A tap also sends mouse and focus events. Reacting to those would redraw the chart
            // under the finger, so only a real pointer or the keyboard previews a run.
            onPointerEnter={(event) => {
              if (event.pointerType === 'mouse') onInspect(slice.runId);
            }}
            onFocus={(event) => {
              if (event.target.matches(':focus-visible')) onInspect(slice.runId);
            }}
            onBlur={() => onInspect(undefined)}
          >
            <td className="tasdiq-nw">
              <Link
                {...ROW_LINK}
                className="tasdiq-rowlink tasdiq-mono"
                to="/projects/$projectKey/evals/$suiteName/runs/$runId"
                params={{ projectKey, suiteName, runId: slice.runId }}
                title={slice.runId}
              >
                {shortRunId(slice.runId)}
              </Link>{' '}
              {slice.state !== 'complete' && <RunLifecycle status={slice.runStatus} />}
            </td>
            <td>
              <ProportionMeter counts={slice.counts} label={`Run ${shortRunId(slice.runId)}`} />
            </td>
            <td className={`tasdiq-num ${failed > 0 ? 'tasdiq-hot' : 'tasdiq-dim'}`}>{failed}</td>
            <td className="tasdiq-nw tasdiq-dim tasdiq-hide-narrow">
              {formatStarted(slice.createdAt)}
            </td>
          </tr>
        );
      })}
    </tbody>
  </table>
);

export { EvalRunsTable };
