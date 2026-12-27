import { expect, it } from 'vitest';
import type { CaseTransition } from '../types.js';
import { changePhrase, countChanges } from '../change-counts.js';

const transition = (
  kind: CaseTransition['kind'],
  baseVerdict: CaseTransition['baseVerdict'],
  candidateVerdict: CaseTransition['candidateVerdict'],
): CaseTransition => ({
  suiteName: 'refunds',
  caseId: `${kind}-${candidateVerdict}`,
  kind,
  baseVerdict,
  candidateVerdict,
  metricDeltas: [],
});

it('counts a case that starts to error once per question it answers', () => {
  const changes = countChanges([
    transition('regressed', 'pass', 'fail'),
    transition('regressed', 'pass', 'error'),
    transition('still_failing', 'fail', 'error'),
    transition('still_failing', 'error', 'error'),
    transition('added', undefined, 'error'),
    transition('fixed', 'fail', 'pass'),
  ]);

  expect(changes).toMatchObject({
    counts: { regressed: 2, fixed: 1, still_failing: 2, added: 1 },
    newlyErrored: 2,
  });
  expect(changePhrase(changes)).toBe('2 regressed, 1 fixed, 2 newly errored');
});

it('shows a fix beside the regressions that hide it in the totals', () => {
  expect(changePhrase({ counts: { regressed: 7, fixed: 1 }, newlyErrored: 0 })).toBe(
    '7 regressed, 1 fixed',
  );
});
