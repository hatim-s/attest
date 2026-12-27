import { caseCell } from '@attest/core/analytics';
import { changePhrase, type CaseSummary, type EvalSlice } from '@attest/core/records';
import { CaseStrip } from '../../components/meters/case-strip.js';
import type { CountPart } from '../../components/meters/proportions.js';
import { shortRunId } from '../../lib/format.js';
import { useTargetHref } from '../frame/use-target-href.js';
import { useDashboardSource } from '../../api/api-client-context.js';
import { isLiveSource } from '../../api/dashboard-source.js';
import { runCounts, runHeadline, type RunChange } from './run-verdict.js';
import { useEvalChanges } from './use-eval-changes.js';

type RunSummaryProps = {
  projectKey: string;
  slice: EvalSlice;
  /** What the run is compared with; null while that loads or when it has no pass rate. */
  change: RunChange | null;
  /** The run's loaded case rows, in run order. The strip draws only these. */
  cases: readonly CaseSummary[];
  /** Opens the comparison with a base run. */
  onCompare: (baseRunId: string) => void;
};

/** Why a slice without a pass rate is off the trend line. */
const PARTIAL_NOTES = {
  complete: '',
  running: ' It joins the pass-rate line when it completes.',
  incomplete: ' No pass rate, so it is not on the trend line.',
} as const satisfies Record<EvalSlice['state'], string>;

/**
 * What changed since the last complete run, in the words `attest eval run --baseline` prints. It
 * is the control that opens the comparison. The counts come from the comparison itself: totals
 * alone cannot tell seven regressions and one fix from six regressions.
 */
const ChangeSince = ({
  projectKey,
  slice,
  baseRunId,
  onCompare,
}: Pick<RunSummaryProps, 'projectKey' | 'slice' | 'onCompare'> & { baseRunId: string }) => {
  const changes = useEvalChanges(projectKey, slice, baseRunId);
  const base = shortRunId(baseRunId);

  if (changes.isPending) return <>Comparing with {base}...</>;

  const { counts, newlyErrored } = changes.data ?? { counts: undefined, newlyErrored: 0 };

  const text =
    counts === undefined
      ? `Compare with ${base}`
      : counts.regressed + counts.fixed + newlyErrored === 0
        ? `Nothing regressed or fixed since ${base}`
        : `${changePhrase({ counts, newlyErrored })} since ${base}`;

  const worse = (counts?.regressed ?? 0) + newlyErrored > 0;

  return (
    <button
      type="button"
      className="attest-change"
      data-worse={worse}
      onClick={() => onCompare(baseRunId)}
    >
      {text}
    </button>
  );
};

/** The counts as one comma-separated phrase, with failures and errors in the hot colour. */
const Counts = ({ parts }: { parts: readonly CountPart[] }) =>
  parts.map((part, index) => (
    <span key={part.text} className={part.hot ? 'attest-hot' : undefined}>
      {index > 0 && ', '}
      {part.text}
    </span>
  ));

/**
 * What happened in one line and one strip: "13 of 24 passed, 7 failed, 4 errored", the change
 * against the previous complete run of this eval, then a mark per loaded case.
 */
const RunSummary = ({ projectKey, slice, change, cases, onCompare }: RunSummaryProps) => {
  const source = useDashboardSource();
  const hrefFor = useTargetHref();
  const counts = runCounts(slice);
  const complete = slice.state === 'complete';

  return (
    <section className="attest-verdict" aria-label="Result">
      <h2>
        {runHeadline(slice)}
        {complete && counts.length > 0 && ', '}
        {complete && <Counts parts={counts} />}
      </h2>
      <p>
        {complete && counts.length === 0 && 'Every case passed. '}
        {!complete && counts.length > 0 && (
          <>
            <Counts parts={counts} />
            {'. '}
          </>
        )}
        {!isLiveSource(source)
          ? 'This report holds one run.'
          : change?.kind === 'none'
            ? 'No earlier completed run to compare with.'
            : change?.kind === 'beyond'
              ? `No completed run among the ${change.read} before this one.`
              : change?.kind === 'compared' && (
                  <ChangeSince
                    projectKey={projectKey}
                    slice={slice}
                    baseRunId={change.previousRunId}
                    onCompare={onCompare}
                  />
                )}
        {PARTIAL_NOTES[slice.state]}
      </p>
      {cases.length > 0 && (
        <CaseStrip
          total={slice.counts.recorded}
          label={`Cases of run ${shortRunId(slice.runId)}, in run order`}
          records={cases.map((summary) => ({
            id: summary.caseId,
            label: summary.caseId,
            verdict: caseCell(summary),
            href: hrefFor({
              kind: 'run-case',
              sourceId: source.id,
              projectKey,
              evalId: summary.suiteName,
              runId: slice.runId,
              caseId: summary.caseId,
            }),
          }))}
        />
      )}
    </section>
  );
};

export { RunSummary };
