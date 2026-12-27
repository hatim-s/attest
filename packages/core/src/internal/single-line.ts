/** Flattens text to one printable line, so stored output cannot move a terminal's cursor. */
const toSingleLine = (text: string): string =>
  text
    // A line break is a control character too, but the `[` after it starts ordinary text.
    .replaceAll(/[^\P{Cc}\s]\[[0-?]*[ -/]*[@-~]/gu, '')
    .replaceAll(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim();

/** Cuts text to at most `limit` UTF-16 units, and ends it with `...` when something is missing. */
const clip = (text: string, limit: number): string => {
  if (text.length <= limit) return text;

  // A cut inside a surrogate pair would leave half a character.
  return `${text
    .slice(0, limit - 3)
    .replace(/[\uD800-\uDBFF]$/u, '')
    .trimEnd()}...`;
};

export { clip, toSingleLine };
