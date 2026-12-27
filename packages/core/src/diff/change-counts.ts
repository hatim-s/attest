import type { CaseTransition, CaseTransitionKind } from './types.js';

type ChangeCounts = {
  counts: Record<CaseTransitionKind, number>;
  /** Cases that error now and did not before. One that passed before is also regressed. */
  newlyErrored: number;
};

/** Counts the transitions of a comparison, or of one eval's part of it. */
const countChanges = (transitions: readonly CaseTransition[]): ChangeCounts => {
  const counts = {
    added: 0,
    removed: 0,
    fixed: 0,
    regressed: 0,
    still_passing: 0,
    still_failing: 0,
  };

  let newlyErrored = 0;

  for (const { kind, baseVerdict, candidateVerdict } of transitions) {
    counts[kind] += 1;

    if (candidateVerdict === 'error' && baseVerdict !== undefined && baseVerdict !== 'error')
      newlyErrored += 1;
  }

  return { counts, newlyErrored };
};

/** The one wording for a change since another run: "7 regressed, 1 fixed, 2 newly errored". */
const changePhrase = ({
  counts: { regressed, fixed },
  newlyErrored,
}: {
  counts: Pick<ChangeCounts['counts'], 'regressed' | 'fixed'>;
  newlyErrored: number;
}): string =>
  [
    `${regressed} regressed`,
    `${fixed} fixed`,
    ...(newlyErrored === 0 ? [] : [`${newlyErrored} newly errored`]),
  ].join(', ');

export { changePhrase, countChanges, type ChangeCounts };
