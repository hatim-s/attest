import type { EvalSlice } from '@attest/core/records';

const segmentOrder = ['error', 'fail', 'skipped', 'notRun', 'pass'] as const;

/** The verdict counts of an eval slice; `notRun` is null when the planned selection is unknown. */
type VerdictCounts = Pick<
  EvalSlice['counts'],
  'passed' | 'failed' | 'errored' | 'skipped' | 'notRun'
>;

const countKeys = {
  error: 'errored',
  fail: 'failed',
  skipped: 'skipped',
  notRun: 'notRun',
  pass: 'passed',
} as const;

const METER_SLOTS = 40;

/** Largest remainders conserve the fixed slot budget; ties use verdict order. */
function allocateSlots(counts: VerdictCounts) {
  const values = segmentOrder.map((kind) => counts[countKeys[kind]] ?? 0);

  if (values.some((value) => !Number.isSafeInteger(value) || value < 0))
    throw new RangeError('Meter counts must be nonnegative safe integers');
  const total = values.reduce((sum, value) => sum + BigInt(value), 0n);

  if (total === 0n) return segmentOrder.map((kind) => ({ kind, slots: 0 }));

  const shares = segmentOrder.map((kind, index) => {
    const numerator = BigInt(counts[countKeys[kind]] ?? 0) * BigInt(METER_SLOTS);

    return { kind, index, slots: Number(numerator / total), remainder: numerator % total };
  });

  const remaining = METER_SLOTS - shares.reduce((sum, share) => sum + share.slots, 0);

  const ranked = [...shares].sort((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
  );

  for (const share of ranked.slice(0, remaining)) share.slots += 1;

  // Preserve evidence of even one error/failure in an otherwise large passing run.
  for (const share of shares) {
    if (
      (share.kind === 'error' || share.kind === 'fail') &&
      counts[countKeys[share.kind]] > 0 &&
      share.slots === 0
    ) {
      const donor = [...shares].sort((a, b) => b.slots - a.slots || a.index - b.index)[0];

      if (donor) {
        donor.slots -= 1;
        share.slots = 1;
      }
    }
  }

  return shares.map(({ kind, slots }) => ({ kind, slots }));
}

type ResultCounts = Omit<VerdictCounts, 'notRun'>;

/** One count in words. Failures and errors are hot. */
type CountPart = { text: string; hot: boolean };

/** The results that are not a pass, leaving out what did not happen. */
const troubleCounts = ({ failed, errored, skipped }: ResultCounts): CountPart[] => [
  ...(failed > 0 ? [{ text: `${failed} failed`, hot: true }] : []),
  ...(errored > 0 ? [{ text: `${errored} errored`, hot: true }] : []),
  ...(skipped > 0 ? [{ text: `${skipped} skipped`, hot: false }] : []),
];

/**
 * The one wording for results: "13 passed, 7 failed, 4 errored", or "13 of 24 passed, 7 failed,
 * 4 errored" when `total` is given.
 */
const resultCounts = (counts: ResultCounts, total?: number): string =>
  [
    `${counts.passed}${total === undefined ? '' : ` of ${total}`} passed`,
    ...troubleCounts(counts).map((part) => part.text),
  ].join(', ');

/** Exact counts remain available even when a small category rounds to zero marks. */
const countsLabel = (counts: VerdictCounts): string => {
  if (counts.notRun === 0) return resultCounts(counts);

  return `${resultCounts(counts)}, ${counts.notRun ?? 'unknown number'} not run`;
};

export {
  allocateSlots,
  countsLabel,
  resultCounts,
  troubleCounts,
  METER_SLOTS,
  type CountPart,
  type VerdictCounts,
};
