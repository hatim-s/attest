import type { CaseVerdict } from '@tasdiq/core/records';
import type { StatusTone } from './status-mark.js';

/** A case's place in a run: its verdict, or why it has none. */
type CaseMark = CaseVerdict | 'skipped' | 'not-run';

/** The one word for each result, wherever a single case is named. */
const VERDICT_WORDS = {
  pass: 'Passed',
  fail: 'Failed',
  error: 'Error',
  skipped: 'Skipped',
  'not-run': 'Not run',
} as const satisfies Record<CaseMark, string>;

const VERDICT_TONES = {
  pass: 'passing',
  fail: 'failing',
  error: 'failing',
  skipped: 'skipped',
} as const satisfies Record<Exclude<CaseMark, 'not-run'>, StatusTone>;

/**
 * The one rule for "did not pass": the case has a result, and it is a failure or an error. A
 * skipped case has no result, so no list or count of failures holds it.
 */
const didNotPass = (mark: CaseMark | null): mark is 'fail' | 'error' =>
  mark === 'fail' || mark === 'error';

export { VERDICT_TONES, VERDICT_WORDS, didNotPass, type CaseMark };
