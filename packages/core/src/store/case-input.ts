import { INPUT_EXCERPT_LIMIT, isString, type JsonValue } from '@tasdiq/contracts';

import { clip, toSingleLine } from '../internal/single-line.js';
import type { StoredCaseExecution } from './types.js';

/** A story is best known by the first turn that did not pass, and then by its first turn. */
const caseInput = ({
  diagnostics: { storyTurns = [] },
  request,
}: Pick<StoredCaseExecution, 'diagnostics' | 'request'>): JsonValue | undefined => {
  const turn = storyTurns.find(({ verdict }) => verdict !== 'pass') ?? storyTurns[0];

  return turn?.input === undefined ? request?.input : turn.input;
};

/**
 * Shows the input of a stored case as one short line, so a reader knows which question it was. It
 * reads the stored input, which redaction has already covered.
 */
const caseInputExcerpt = (
  execution: Pick<StoredCaseExecution, 'diagnostics' | 'request'>,
): string | undefined => {
  const input = caseInput(execution);

  if (input === undefined) return undefined;

  const text = clip(
    toSingleLine(isString(input) ? input : JSON.stringify(input)),
    INPUT_EXCERPT_LIMIT,
  );

  return text === '' ? undefined : text;
};

export { caseInputExcerpt };
