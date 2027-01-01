import { describe, expect, it } from 'vitest';
import { maskLiterals } from '../mask-literals.js';

/** Shows what is left of a source, with every run of blanks as one space. */
const visible = (source: string): string => maskLiterals(source).replace(/ +/gu, ' ');

describe('masking what is not code', () => {
  it.each([
    ["a('x') // b('y')\nc", "a(' ') \nc"],
    ["a /* b('y')\n */ ('x')", "a (' ')"],
    ['a("it\'s \\"b\\"") + c', 'a(" ") + c'],
    ['`a ${b(`c ${d}`)} e` + f', '` ${b(` ${d}`)} ` + f'],
    ['`${ { a: { b: 1 } } } c` + d', '`${ { a: { b: 1 } } } ` + d'],
    ["a = /[/'\"`]/u.test(b) ? 'c' : d", "a = / /u.test(b) ? ' ' : d"],
    ["return /'/u, a / b / c, 'd'", "return / /u, a / b / c, ' '"],
    ["return!/'/.test(a) || a[0]! / 2 + 'b'", "return!/ /.test(a) || a[0]! / 2 + ' '"],
    ["n! / 2 + 'a'", "n! / 2 + ' '"],
    ["i++ / 2 + 'a' / i--  / 2", "i++ / 2 + ' ' / i-- / 2"],
    ["if (!/'/u.test(a)) b = !/'/u", 'if (!/ /u.test(a)) b = !/ /u'],
    [
      "if (f(a)) /`/u.test(b); while (c)/'/u.exec('d')",
      "if (f(a)) / /u.test(b); while (c)/ /u.exec(' ')",
    ],
    ["Symbol.for(a) / 2 + 'b'", "Symbol.for(a) / 2 + ' '"],
    ["(a) / b + 'c' / d", "(a) / b + ' ' / d"],
  ])('masks %j', (source, expected) => {
    expect(visible(source)).toBe(expected);
  });

  it.each(["'open", '`open ${a', '`open ${a} b', '/* open', 'a = /open', '"\\', ''])(
    'keeps every index of the unfinished source %j',
    (source) => {
      expect(maskLiterals(source)).toHaveLength(source.length);
    },
  );
});
