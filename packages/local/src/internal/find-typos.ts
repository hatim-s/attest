/** Most names a suggestion lists. */
const SUGGESTION_LIMIT = 3;

/** Counts the single-character edits, swaps included, that turn one word into the other. */
const editDistance = (left: string, right: string): number => {
  const rows = Array.from({ length: left.length + 1 }, (_, row) =>
    Array.from({ length: right.length + 1 }, (_, column) => (row === 0 ? column : row)),
  );

  const at = (row: number, column: number): number => rows[row]?.[column] ?? Infinity;

  for (let row = 1; row <= left.length; row += 1) {
    for (let column = 1; column <= right.length; column += 1) {
      const same = left[row - 1] === right[column - 1];
      const swapped = left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1];

      rows[row]![column] = Math.min(
        at(row - 1, column) + 1,
        at(row, column - 1) + 1,
        at(row - 1, column - 1) + (same ? 0 : 1),
        swapped ? at(row - 2, column - 2) + 1 : Infinity,
      );
    }
  }

  return at(left.length, right.length);
};

/** Keeps the candidates close enough to be a typo of `word`, closest first. */
const findTypos = <Candidate>(
  word: string,
  candidates: readonly Candidate[],
  nameOf: (candidate: Candidate) => string,
): Candidate[] => {
  // One edit in three characters still reads as the same word.
  const allowed = Math.max(1, Math.floor(word.length / 3));

  return candidates
    .flatMap((candidate) => {
      const distance = editDistance(word, nameOf(candidate));

      return distance <= allowed ? [{ candidate, distance }] : [];
    })
    .sort((left, right) => left.distance - right.distance)
    .map(({ candidate }) => candidate);
};

/** Lists names as `a`, `b` or `c`, each in backticks. */
const joinNames = (names: readonly string[]): string => {
  const quoted = names.map((name) => `\`${name}\``);

  return quoted.length < 2
    ? quoted.join('')
    : `${quoted.slice(0, -1).join(', ')} or ${quoted.at(-1)}`;
};

/** Starts a hint with the closest names; empty when nothing is close. */
const didYouMean = (suggestions: readonly string[]): string =>
  suggestions.length === 0 ? '' : `Did you mean ${joinNames(suggestions)}? `;

export { SUGGESTION_LIMIT, didYouMean, findTypos };
