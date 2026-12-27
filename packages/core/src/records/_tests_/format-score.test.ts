import { expect, it } from 'vitest';
import { formatScore } from '../format-score.js';

it('rounds a score without turning it into a whole number', () => {
  expect(formatScore(0.6666666666666666)).toBe('0.667');
  expect(formatScore(1)).toBe('1');
  expect(formatScore(0.99996)).toBe('0.999');
  expect(formatScore(0.0001)).toBe('0.001');
});
