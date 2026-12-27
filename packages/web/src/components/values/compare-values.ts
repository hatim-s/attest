import { isJsonArray, isJsonObject, isString, type JsonValue } from '@attest/contracts';

/** A stretch of a shown value, and whether the other value lacks it. */
type Piece = { text: string; differs: boolean };

type MarkedValue = { format: 'text' | 'json'; pieces: Piece[] };

type ValueComparison =
  | { kind: 'same' }
  /** `spacing` means only spaces and line breaks differ, which marks alone would not show. */
  | { kind: 'differs' | 'spacing'; left: MarkedValue; right: MarkedValue };

/** The exact comparison fills a table of left by right, so a larger one is not worth its time. */
const TABLE_LIMIT = 1_000_000;

/** Texts that share fewer words than this are marked whole: stray common words are only noise. */
const LEAST_SHARED = 1 / 3;

/**
 * Says which items of each list belong to their longest common subsequence. Past the table limit
 * everything between the common start and end counts as different.
 */
const findShared = (left: readonly string[], right: readonly string[]) => {
  const inLeft = left.map(() => false);
  const inRight = right.map(() => false);
  const shorter = Math.min(left.length, right.length);
  let start = 0;
  let end = 0;

  while (start < shorter && left[start] === right[start]) {
    inLeft[start] = true;
    inRight[start] = true;
    start += 1;
  }

  while (end < shorter - start && left.at(-1 - end) === right.at(-1 - end)) {
    end += 1;
    inLeft[left.length - end] = true;
    inRight[right.length - end] = true;
  }

  const rows = left.length - start - end;
  const columns = right.length - start - end;

  if (rows * columns === 0 || rows * columns > TABLE_LIMIT) return { inLeft, inRight };

  // Each cell holds the longest match between what is left of both lists from that point on.
  const width = columns + 1;
  const lengths = new Uint32Array((rows + 1) * width);
  const lengthAt = (row: number, column: number) => lengths[row * width + column] ?? 0;

  for (let row = rows - 1; row >= 0; row -= 1)
    for (let column = columns - 1; column >= 0; column -= 1)
      lengths[row * width + column] =
        left[start + row] === right[start + column]
          ? lengthAt(row + 1, column + 1) + 1
          : Math.max(lengthAt(row + 1, column), lengthAt(row, column + 1));

  for (let row = 0, column = 0; row < rows && column < columns;) {
    if (left[start + row] === right[start + column]) {
      inLeft[start + row] = true;
      inRight[start + column] = true;
      row += 1;
      column += 1;
    } else if (lengthAt(row + 1, column) >= lengthAt(row, column + 1)) row += 1;
    else column += 1;
  }

  return { inLeft, inRight };
};

const isSpace = (text: string) => text.trim() === '';

const joinPieces = (pieces: readonly Piece[]): Piece[] => {
  const joined: Piece[] = [];

  for (const { text, differs } of pieces) {
    const last = joined.at(-1);

    if (last?.differs === differs) last.text += text;
    else joined.push({ text, differs });
  }

  return joined;
};

/** Marks the space between two differing words, so a changed phrase reads as one mark. */
const bridgeSpaces = (pieces: readonly Piece[]): Piece[] =>
  pieces.map(({ text, differs }, index) => ({
    text,
    differs:
      differs ||
      (isSpace(text) && pieces[index - 1]?.differs === true && pieces[index + 1]?.differs === true),
  }));

/** Words, runs of space, and single punctuation marks. */
const toWords = (text: string): string[] =>
  text.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) ?? [];

const compareTexts = (left: string, right: string): ValueComparison => {
  if (left === right) return { kind: 'same' };

  const leftWords = toWords(left);
  const rightWords = toWords(right);
  const { inLeft, inRight } = findShared(leftWords, rightWords);
  const countWords = (words: readonly string[]) => words.filter((word) => !isSpace(word)).length;
  const shared = countWords(leftWords.filter((_, index) => inLeft[index]));
  const longer = Math.max(countWords(leftWords), countWords(rightWords));
  const alike = shared >= longer * LEAST_SHARED;

  const mark = (words: readonly string[], found: readonly boolean[]): MarkedValue => ({
    format: 'text',
    pieces: joinPieces(
      bridgeSpaces(
        words.map((text, index) => ({ text, differs: !alike || found[index] !== true })),
      ),
    ),
  });

  return {
    kind: shared === longer ? 'spacing' : 'differs',
    left: mark(leftWords, inLeft),
    right: mark(rightWords, inRight),
  };
};

/** Copies a value with its object keys in the order `like` has them, since key order has no meaning. */
const orderKeys = (value: JsonValue, like: JsonValue | undefined): JsonValue => {
  if (isJsonArray(value))
    return value.map((item, index) =>
      orderKeys(item, like !== undefined && isJsonArray(like) ? like[index] : undefined),
    );

  if (!isJsonObject(value)) return value;

  const model = like !== undefined && isJsonObject(like) ? like : {};
  const keys = new Set([...Object.keys(model), ...Object.keys(value)]);

  return Object.fromEntries(
    [...keys].flatMap((key) => {
      const item = value[key];

      return item === undefined ? [] : [[key, orderKeys(item, model[key])] as const];
    }),
  );
};

const compareJson = (left: JsonValue, right: JsonValue): ValueComparison => {
  const leftText = JSON.stringify(left, null, 2);
  const rightText = JSON.stringify(orderKeys(right, left), null, 2);

  if (leftText === rightText) return { kind: 'same' };

  const leftLines = leftText.split('\n');
  const rightLines = rightText.split('\n');

  // A comma only says that another line follows, so it is not a difference in this one.
  const withoutComma = (line: string) => line.replace(/,$/u, '');

  const { inLeft, inRight } = findShared(leftLines.map(withoutComma), rightLines.map(withoutComma));

  const mark = (lines: readonly string[], found: readonly boolean[]): MarkedValue => ({
    format: 'json',
    pieces: joinPieces(
      lines.flatMap((line, index) => {
        const content = line.trimStart();

        // The indent stays outside the mark, which would otherwise cover empty margins.
        return [
          { text: (index === 0 ? '' : '\n') + line.slice(0, -content.length), differs: false },
          { text: content, differs: found[index] !== true },
        ];
      }),
    ),
  });

  return { kind: 'differs', left: mark(leftLines, inLeft), right: mark(rightLines, inRight) };
};

/**
 * Compares two recorded values word by word when both are text, and line by line when both are
 * JSON. A text and a JSON value have no common form, so there is nothing to mark.
 */
const compareValues = (left: JsonValue, right: JsonValue): ValueComparison | undefined => {
  if (isString(left) && isString(right)) return compareTexts(left, right);

  return isString(left) || isString(right) ? undefined : compareJson(left, right);
};

export { compareValues, type MarkedValue, type ValueComparison };
