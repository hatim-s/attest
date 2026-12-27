import type { JsonValue } from '@attest/contracts';
import { expect, it } from 'vitest';
import { compareValues, type MarkedValue } from '../compare-values.js';

/** Writes a marked value with brackets around the parts that differ. */
const written = ({ pieces }: MarkedValue) =>
  pieces.map(({ text, differs }) => (differs ? `[${text}]` : text)).join('');

const compared = (left: JsonValue, right: JsonValue) => {
  const comparison = compareValues(left, right);

  return comparison !== undefined && 'left' in comparison
    ? [comparison.kind, written(comparison.left), written(comparison.right)]
    : comparison;
};

it('marks the words that differ between two texts', () => {
  expect(compared('We refund you within 30 days.', 'We refund you within two weeks.')).toEqual([
    'differs',
    'We refund you within [30 days].',
    'We refund you within [two weeks].',
  ]);
});

it('marks only the two words that were edited far apart in a long text', () => {
  const text = (first: string, second: string) =>
    Array.from({ length: 1_200 }, (_, index) =>
      index === 100 ? first : index === 1_100 ? second : `word${index}`,
    ).join(' ');

  const comparison = compareValues(text('red', 'cold'), text('blue', 'warm'));

  if (comparison?.kind !== 'differs') throw new Error('Expected marked values.');

  const marks = ({ pieces }: MarkedValue) =>
    pieces.flatMap((piece) => (piece.differs ? [piece.text] : []));

  expect(marks(comparison.left)).toEqual(['red', 'cold']);
  expect(marks(comparison.right)).toEqual(['blue', 'warm']);
});

it('marks nothing once two long values have too little in common to compare', () => {
  const text = (word: string) =>
    Array.from({ length: 20_000 }, (_, index) => `${word}${index}`).join(' ');

  expect(compared(text('left'), text('right'))).toEqual({ kind: 'unlike' });
});

it('never calls values alike once a secret was redacted from one of them', () => {
  const redacted = { kind: 'redacted' };

  expect(compared({ token: '[REDACTED]' }, { token: '[REDACTED]' })).toEqual(redacted);
  expect(compared('Key [REDACTED]\n', 'Key [REDACTED]')).toEqual(redacted);
  expect(compared('Key [REDACTED] is on', 'Key [REDACTED] is off')).toEqual([
    'differs',
    'Key [REDACTED] is [on]',
    'Key [REDACTED] is [off]',
  ]);
});

it('marks texts whole when they share only stray words', () => {
  expect(compared('I cannot help with that.', 'Refunds go back to the card, with thanks.')).toEqual(
    ['differs', '[I cannot help with that.]', '[Refunds go back to the card, with thanks.]'],
  );
});

it('says when only the spacing differs', () => {
  expect(compared('30 days\n', '30 days')).toEqual(['spacing', '30 days[\n]', '30 days']);
});

it('ignores key order and trailing commas in JSON, and marks the lines that differ', () => {
  expect(compared({ a: 1, b: [2] }, { b: [2], a: 1 })).toEqual({ kind: 'same' });

  expect(compared({ a: 1, b: 2 }, { b: 3, a: 1 })).toEqual([
    'differs',
    '{\n  "a": 1,\n  ["b": 2]\n}',
    '{\n  "a": 1,\n  ["b": 3]\n}',
  ]);

  expect(compared({ a: 1 }, { c: 4, a: 1 })).toEqual([
    'differs',
    '{\n  "a": 1\n}',
    '{\n  "a": 1,\n  ["c": 4]\n}',
  ]);
});

it('compares nothing across a text and a JSON value', () => {
  expect(compared('30', 30)).toBeUndefined();
});
