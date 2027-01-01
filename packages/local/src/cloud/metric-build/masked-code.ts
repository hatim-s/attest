import { maskLiterals } from '@tasdiq/core';

/** Source text, and the same text with everything blanked that is not code. */
type MaskedCode = { text: string; mask: string };

/** A string in code, with the index where the match before it starts. */
type FoundString = { value: string; index: number };

const maskCode = (text: string): MaskedCode => ({ text, mask: maskLiterals(text) });

/** Joins names into the alternatives of a pattern. */
const alternatives = (names: Iterable<string>): string =>
  [...names].map((name) => name.replaceAll('$', String.raw`\$`)).join('|');

/** Finds the strings that directly follow a pattern in code, such as the name after `from`. */
const stringsAfter = ({ text, mask }: MaskedCode, pattern: string, closing = ''): FoundString[] =>
  [
    ...mask.matchAll(
      new RegExp(
        String.raw`(?:${pattern})\s*(?<quote>["'\x60])(?<text> *)\k<quote>${closing}`,
        'dgu',
      ),
    ),
  ].map(({ index, indices }) => ({ index, value: text.slice(...indices!.groups!.text!) }));

/** Finds the names in calls such as `load('name')` that have no other argument. */
const stringArguments = (code: MaskedCode, callee: string): FoundString[] =>
  stringsAfter(code, String.raw`(?:${callee})\s*\(`, String.raw`\s*,?\s*\)`);

export { alternatives, maskCode, stringArguments, stringsAfter, type MaskedCode };
