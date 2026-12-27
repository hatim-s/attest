import { describe, expect, it } from 'vitest';

import { readJsonPointer, resolveJsonPointer } from '../schema/json-pointer.js';

const HISTORY = { history: [{ text: 'first' }, { text: 'last' }], '-1': 'a field' };

describe('JSON pointers', () => {
  it.each([
    ['/history/0/text', 'first'],
    ['/history/-1/text', 'last'],
    ['/history/-2/text', 'first'],
    ['/-1', 'a field'],
  ])('reads %s', (pointer, value) => {
    expect(resolveJsonPointer(HISTORY, pointer)).toEqual({ found: true, value });
    expect(readJsonPointer(HISTORY, pointer)).toBe(value);
  });

  it.each(['/history/2', '/history/-3', '/history/-0', '/history/01', '/history/-'])(
    'finds nothing at %s',
    (pointer) => {
      expect(resolveJsonPointer(HISTORY, pointer)).toEqual({ found: false });
      expect(readJsonPointer(HISTORY, pointer)).toBeUndefined();
    },
  );
});
