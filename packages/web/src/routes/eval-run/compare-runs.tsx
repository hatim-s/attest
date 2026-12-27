import type { Ref } from 'react';
import { changePhrase, type EvalSlice } from '@attest/core/records';
import { EmptyState } from '../../components/empty/empty-state.js';
import { formatCount, formatStarted, shortRunId } from '../../lib/format.js';
import { ChangedCase, LISTED } from './changed-case.js';
import { runResult } from './run-verdict.js';
import { useEvalChanges } from './use-eval-changes.js';

type CompareRunsProps = {
  projectKey: string;
  suiteName: string;
  runId: string;
  /** Earlier finished slices of this eval, newest first. */
  earlier: readonly EvalSlice[];
  /** The base run in the address; undefined while the comparison is closed. */
  base: string | undefined;
  /** The base a closed comparison opens with. */
  defaultBase: string;
  onBase: (baseRunId: string | undefined) => void;
  /** Lets the summary bring the comparison into view. */
  panel: Ref<HTMLDetailsElement>;
};

/** The comparison against one base run, filtered to this eval. Read only while it is open. */
const Comparison = ({
  projectKey,
  suiteName,
  runId,
  baseRunId,
}: Pick<CompareRunsProps, 'projectKey' | 'suiteName' | 'runId'> & { baseRunId: string }) => {
  const changes = useEvalChanges(projectKey, { suiteName, runId }, baseRunId);

  if (changes.data === undefined)
    return changes.error === null ? (
      <p className="attest-loading" role="status">
        Comparing with {shortRunId(baseRunId)}...
      </p>
    ) : (
      <EmptyState
        title="Could not compare the runs"
        description={changes.error.message}
        action={{ label: 'Try again', onAction: () => void changes.refetch() }}
      />
    );

  const { transitions, counts, newlyErrored } = changes.data;

  const listed = LISTED.flatMap((kind) =>
    transitions.flatMap((transition) => (transition.kind === kind ? [{ kind, transition }] : [])),
  );

  const membership = [
    ...(counts.added > 0 ? [`${counts.added} new`] : []),
    ...(counts.removed > 0 ? [`${counts.removed} dropped`] : []),
  ];

  return (
    <>
      <p>
        {[changePhrase({ counts, newlyErrored }), ...membership].join(', ')} since{' '}
        {shortRunId(baseRunId)}. {formatCount(counts.still_failing, 'case')} still failing,{' '}
        {counts.still_passing} still passing.
      </p>
      {listed.length > 0 && (
        <ul className="attest-alist">
          {listed.map(({ kind, transition }) => (
            <ChangedCase
              key={transition.caseId}
              projectKey={projectKey}
              suiteName={suiteName}
              runId={runId}
              baseRunId={baseRunId}
              kind={kind}
              transition={transition}
            />
          ))}
        </ul>
      )}
    </>
  );
};

/**
 * "Compare with another run". The address holds the base while it is open, so going back returns to
 * the same comparison and another run starts without one. Nothing is fetched while it is closed.
 */
const CompareRuns = (props: CompareRunsProps) => {
  const { earlier, base, defaultBase, onBase, panel, ...scope } = props;
  const open = base !== undefined;
  const baseRunId = base ?? defaultBase;

  return (
    <details
      ref={panel}
      className="attest-disc attest-compare"
      open={open}
      onToggle={(event) => {
        // Opening from the address also fires this, and then there is nothing left to change.
        if (event.currentTarget.open !== open)
          onBase(event.currentTarget.open ? defaultBase : undefined);
      }}
    >
      <summary>
        Compare with another run
        <span className="attest-dim">{shortRunId(baseRunId)}</span>
      </summary>
      {open && (
        <div className="attest-disc-b">
          <label className="attest-field-inline">
            Compare with{' '}
            <select value={baseRunId} onChange={(event) => onBase(event.target.value)}>
              {earlier.map((slice) => (
                <option key={slice.runId} value={slice.runId}>
                  {shortRunId(slice.runId)}, {formatStarted(slice.createdAt)}, {runResult(slice)}
                </option>
              ))}
              {/* A shared address can name a run older than the ones read here. */}
              {!earlier.some((slice) => slice.runId === baseRunId) && (
                <option value={baseRunId}>{shortRunId(baseRunId)}</option>
              )}
            </select>
          </label>
          <Comparison {...scope} baseRunId={baseRunId} />
        </div>
      )}
    </details>
  );
};

export { CompareRuns };
