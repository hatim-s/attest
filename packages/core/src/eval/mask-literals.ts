/** Words after which a slash starts a regular expression instead of a division. */
const wordsBeforeExpression = new Set([
  'await',
  'case',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
]);

/** Reports whether a slash after this code starts a regular expression. */
const startsExpression = (codeBefore: string, isAfterCondition: boolean): boolean => {
  const before = codeBefore.trimEnd();
  const last = before.at(-1);

  if (last === undefined || (last === ')' && isAfterCondition)) return true;

  if (/[\w$]/u.test(last))
    return wordsBeforeExpression.has(/[\w$]+$/u.exec(before.slice(-12))?.[0] ?? '');

  // `n++ / 2`, and `n! / 2` in TypeScript. In `return !/a/` and `b = !/a/` no value is before the `!`.
  if (/(?:\+\+|--|[)\]]!)$/u.test(before)) return false;
  const asserted = /([\w$]+)!$/u.exec(before.slice(-12))?.[1];

  if (asserted !== undefined && !wordsBeforeExpression.has(asserted)) return false;

  return !/[)\]"'`]/u.test(last);
};

/** Returns the index after a string, template text or regular expression that starts before `from`. */
const skipUntil = (source: string, from: number, isEnd: (character: string) => boolean): number => {
  let at = from;

  while (at < source.length && !isEnd(source[at]!)) at += source[at] === '\\' ? 2 : 1;

  return Math.min(at, source.length);
};

/** Returns the index of the slash or line end that closes a regular expression. */
const skipExpression = (source: string, from: number): number => {
  let isInClass = false;

  return skipUntil(source, from, (character) => {
    if (character === '[') isInClass = true;
    else if (character === ']') isInClass = false;

    return character === '\n' || (character === '/' && !isInClass);
  });
};

/**
 * Blanks everything in TypeScript or JavaScript that is not code: comments, and what is inside
 * strings, templates and regular expressions. Quotes stay, and so does the code in a template's
 * `${}`. Every character keeps its index, so a caller can find a string in the result and read its
 * text from the source. This takes one pass and does not parse, so a slash can be misread in rare
 * code. The result serves early errors only.
 */
const maskLiterals = (source: string): string => {
  const parts: string[] = [];
  /** For each open `${`, the number of braces that are open inside it. */
  const templates: number[] = [];
  /** For each open parenthesis, whether it holds the condition of an `if` or a loop. */
  const conditions: boolean[] = [];
  let isAfterCondition = false;
  let copied = 0;
  let at = 0;

  /** The last code before this index. The last two parts are code and a blank. */
  const readBefore = (): string =>
    [parts.at(-2), parts.at(-1), source.slice(Math.max(copied, at - 200), at)]
      .map((part) => part?.slice(-200) ?? '')
      .join('');

  /** Copies the code before `start`, and blanks what lies between `start` and `end`. */
  const blank = (start: number, end: number): void => {
    parts.push(source.slice(copied, start), ' '.repeat(end - start));
    copied = end;
    at = end;
  };

  /** Blanks template text up to its closing backtick or the next `${`, and steps over that. */
  const blankTemplate = (start: number): void => {
    let end = skipUntil(source, start, (character) => character === '`' || character === '$');

    while (source[end] === '$' && source[end + 1] !== '{')
      end = skipUntil(source, end + 1, (character) => character === '`' || character === '$');

    blank(start, end);

    if (source[end] === '$') {
      templates.push(0);
      at = end + 2;
    } else at = Math.min(end + 1, source.length);
  };

  while (at < source.length) {
    const character = source[at]!;
    const next = source[at + 1];
    const depth = templates.at(-1);

    if (character === '/' && next === '/') {
      const end = source.indexOf('\n', at);
      blank(at, end === -1 ? source.length : end);
    } else if (character === '/' && next === '*') {
      const end = source.indexOf('*/', at + 2);
      blank(at, end === -1 ? source.length : end + 2);
    } else if (character === '"' || character === "'") {
      const end = skipUntil(source, at + 1, (each) => each === character || each === '\n');
      blank(at + 1, end);
      at = Math.min(end + 1, source.length);
    } else if (character === '`') {
      blankTemplate(at + 1);
    } else if (character === '/' && startsExpression(readBefore(), isAfterCondition)) {
      const end = skipExpression(source, at + 1);
      blank(at + 1, end);
      at = Math.min(end + 1, source.length);
    } else if (depth !== undefined && character === '}' && depth === 0) {
      templates.pop();
      blankTemplate(at + 1);
    } else {
      if (depth !== undefined && (character === '{' || character === '}'))
        templates[templates.length - 1] = depth + (character === '{' ? 1 : -1);

      if (character === '(')
        conditions.push(/(?<![\w$.])(?:if|while|with|for(?:\s+await)?)\s*$/u.test(readBefore()));
      else if (character === ')') isAfterCondition = conditions.pop() ?? false;
      at++;
    }
  }

  return [...parts, source.slice(copied)].join('');
};

export { maskLiterals };
