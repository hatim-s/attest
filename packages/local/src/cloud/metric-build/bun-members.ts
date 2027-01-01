import {
  alternatives,
  freeName,
  stringArguments,
  stringsAfter,
  type MaskedCode,
} from './masked-code.js';

/** Members of `Bun` in the cloud's metric runtime. */
const cloudBunMembers = new Set([
  'argv',
  'env',
  'file',
  'inspect',
  'main',
  'nanoseconds',
  'revision',
  'sleep',
  'sleepSync',
  'stderr',
  'stdin',
  'stdout',
  'version',
  'write',
]);

/** Splits `{ a, b as c, d: e, type F }` into the names that it takes, without types. */
const takenNames = (list: string): string[] =>
  list.split(',').flatMap((entry) => {
    const [name = '', next] = entry.trim().split(/[\s:=]+/u);

    return name === '' ||
      name.startsWith('...') ||
      (name === 'type' && next !== undefined && next !== 'as')
      ? []
      : [name];
  });

/** Lists the names that code gives to the whole `Bun` object, such as `b` in `const b = Bun`. */
const findBunObjects = (code: MaskedCode): string[] => {
  const { mask } = code;
  const objects = /\b(?:const|let|var|class|function)\s+Bun\b/u.test(mask) ? [] : ['Bun'];

  for (const [, name] of mask.matchAll(/(?<![\w$])([\w$]+)\s*=\s*(?:globalThis\.)?Bun\s*[;,\n]/gu))
    objects.push(name!);

  // Each match ends right before the name of the module, so its end says which import it is.
  for (const { index, value } of [
    ...stringsAfter(
      code,
      String.raw`\bimport\s+(?:\*\s*as\s+)?[\w$]+\s*(?:,\s*\{[^{}]*\}\s*)?from`,
    ),
    ...stringArguments(code, String.raw`(?<![\w$])[\w$]+\s*=\s*(?:__)?require`),
  ]) {
    if (value !== 'bun') continue;
    const name = /^(?:import\s+(?:\*\s*as\s+)?)?([\w$]+)/u.exec(mask.slice(index))?.[1];

    if (name !== undefined) objects.push(name);
  }

  return objects;
};

/**
 * Lists the members of `Bun` that code uses although the cloud does not have them. Code that first
 * looks whether a member exists has another way, so that member does not count.
 */
const findMissingBunMembers = (code: MaskedCode): string[] => {
  const { mask } = code;

  const names = [
    ...stringsAfter(code, String.raw`\bimport\s+(?:[\w$]+\s*,\s*)?\{[^{}]*\}\s*from`),
  ].flatMap(({ index, value }) =>
    value === 'bun' ? takenNames(/\{([^{}]*)\}/u.exec(mask.slice(index))?.[1] ?? '') : [],
  );

  const objects = findBunObjects(code);

  if (objects.length > 0) {
    const object = String.raw`${freeName}(?:globalThis\.)?(?:${alternatives(objects)})`;

    for (const { 1: list } of mask.matchAll(
      new RegExp(String.raw`\{([^{}]*)\}\s*=\s*${object}\s*(?:[;,\n)]|$)`, 'gu'),
    ))
      names.push(...takenNames(list!));

    names.push(
      ...stringsAfter(code, String.raw`${object}\s*(?:\?\.\s*)?\[`).map(({ value }) => value),
    );

    for (const { 1: name, 2: next } of mask.matchAll(
      new RegExp(String.raw`${object}\s*\??\.\s*([\w$]+)\s*(.?)`, 'gu'),
    )) {
      // In TypeScript, `Bun.BunFile` and `Bun.Serve.Options` are types, because nothing calls them.
      const isType = /^[A-Z]/u.test(name!) && !['(', '`'].includes(next!);

      const member = String.raw`(?:${alternatives(objects)})\s*\??\.\s*${alternatives([name!])}(?![\w$])`;

      const isLookedFor = new RegExp(
        String.raw`typeof\s+(?:globalThis\.)?${member}|${member}\s*(?:\?|&&|\|\||[!=]==?)|\b(?:if|while)\s*\(\s*!?\s*(?:globalThis\.)?${member}\s*\)`,
        'u',
      ).test(mask);

      if (!isType && !isLookedFor) names.push(name!);
    }
  }

  return [...new Set(names)].filter((name) => !cloudBunMembers.has(name));
};

export { findMissingBunMembers };
