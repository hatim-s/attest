// The package entry also brings in its word, line and JSON comparisons.
import { diffArrays } from 'diff/lib/diff/array.js';
import { isJsonArray, isJsonObject, isString, type JsonValue } from '@attest/contracts';

/** A stretch of a shown value, and whether the other value lacks it. */
type Piece = { text: string; differs: boolean };

type MarkedValue = { format: 'text' | 'json'; pieces: Piece[] };

type ValueComparison =
  | { kind: 'same' }
  /** Something was redacted from two values that otherwise match, so their match proves nothing. */
  | { kind: 'redacted' }
  /** The comparison took too long, which only values with little in common do. */
  | { kind: 'unlike' }
  /** `spacing` means only spaces and line breaks differ, which marks alone would not show. */
  | { kind: 'differs' | 'spacing'; left: MarkedValue; right: MarkedValue };

/** What every recorder writes in place of a secret. */
const REDACTED = '[REDACTED]';

/** Marks help with values that are mostly alike, and those take a few milliseconds. */
const COMPARE_LIMIT_MS = 100;

/** Texts that share fewer words than this are marked whole: stray common words are only noise. */
const LEAST_SHARED = 1 / 3;

/** Says which items of each list the other one has in the same order, or nothing when it takes too long. */
const findShared = (left: readonly string[], right: readonly string[]) => {
  const changes = diffArrays([...left], [...right], { timeout: COMPARE_LIMIT_MS });

  if (changes === undefined) return undefined;

  return {
    inLeft: changes.flatMap(({ added, removed, value }) =>
      added ? [] : value.map(() => !removed),
    ),
    inRight: changes.flatMap(({ added, removed, value }) =>
      removed ? [] : value.map(() => !added),
    ),
  };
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
  const found = findShared(leftWords, rightWords);

  if (found === undefined) return { kind: 'unlike' };

  const { inLeft, inRight } = found;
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

  const found = findShared(leftLines.map(withoutComma), rightLines.map(withoutComma));

  if (found === undefined) return { kind: 'unlike' };

  const { inLeft, inRight } = found;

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
  if (isString(left) !== isString(right)) return undefined;

  const comparison =
    isString(left) && isString(right) ? compareTexts(left, right) : compareJson(left, right);

  // The same placeholder can stand for two different secrets.
  return (comparison.kind === 'same' || comparison.kind === 'spacing') &&
    [left, right].some((value) => JSON.stringify(value).includes(REDACTED))
    ? { kind: 'redacted' }
    : comparison;
};

export { compareValues, type MarkedValue, type ValueComparison };
