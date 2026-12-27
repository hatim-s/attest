import type { InvocationDiagnostics } from '../types.js';
import { markCut } from './cut-text.js';

type StoredDiagnostics = Omit<InvocationDiagnostics, 'stderrExcerpt'> & { stderrExcerpt?: string };

/**
 * Turns redacted diagnostics into the shape records and command output use, where stderr is one
 * text with a visible marker. Redaction must come first, because it needs the `cut` field.
 */
const toStoredDiagnostics = ({
  stderrExcerpt,
  ...diagnostics
}: InvocationDiagnostics): StoredDiagnostics =>
  stderrExcerpt === undefined
    ? diagnostics
    : { ...diagnostics, stderrExcerpt: markCut(stderrExcerpt) };

export { toStoredDiagnostics };
