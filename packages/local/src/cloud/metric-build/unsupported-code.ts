import { isBuiltin } from 'node:module';
import { listStaticImports, maskLiterals } from '@tasdiq/core';
import type { BunMetafile } from './bun-build.js';

/** Built-in modules of the cloud's metric runtime, without their `node:` prefix. */
const cloudBuiltins = new Set([
  'assert',
  'assert/strict',
  'buffer',
  'bun',
  'console',
  'crypto',
  'events',
  'fs',
  'fs/promises',
  // Bun adds this import when a CommonJS package requires a built-in.
  'module',
  'os',
  'path',
  'path/posix',
  'process',
  'string_decoder',
  'timers',
  'timers/promises',
  'url',
  'util',
  'util/types',
]);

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

/** Source text, and the same text with everything blanked that is not code. */
type Code = { text: string; mask: string };

type FileImport = BunMetafile['inputs'][string]['imports'][number];

const readCode = (text: string): Code => ({ text, mask: maskLiterals(text) });

const isCloudBuiltin = (specifier: string): boolean =>
  cloudBuiltins.has(specifier.replace(/^node:/u, ''));

const alternatives = (names: Iterable<string>): string =>
  [...names].map((name) => name.replaceAll('$', String.raw`\$`)).join('|');

/** Lists the strings that directly follow a pattern in code, such as the name after `from`. */
const stringsAfter = ({ text, mask }: Code, pattern: string, closing = ''): string[] =>
  [
    ...mask.matchAll(
      new RegExp(
        String.raw`(?:${pattern})\s*(?<quote>["'\x60])(?<text> *)\k<quote>${closing}`,
        'dgu',
      ),
    ),
  ].map(({ indices }) => text.slice(...indices!.groups!.text!));

/** Lists the names in calls such as `load('name')` that have no other argument. */
const stringArguments = (code: Code, callee: string): string[] =>
  stringsAfter(code, String.raw`(?:${callee})\s*\(`, String.raw`\s*,?\s*\)`);

/**
 * Lists what code loads through a `require` that Bun does not follow, because the code makes it with
 * `createRequire` or passes Bun's own to a variable.
 */
const findHiddenRequires = (code: Code): string[] => {
  const { mask } = code;
  const creators = new Set(['createRequire']);

  for (const [, alias] of mask.matchAll(/\bcreateRequire\s+as\s+([\w$]+)/gu)) creators.add(alias!);

  const created = String.raw`(?<![\w$])(?:${alternatives(creators)})\s*\([^()]*\)`;

  // The look-behind keeps the search linear on long words.
  const variables = [
    ...mask.matchAll(
      new RegExp(
        String.raw`(?<![\w$])([\w$]+)\s*=\s*(?:(?:[\w$]+\.)?${created}|(?:__|import\.meta\.)?require)\s*(?:[;,\n]|$)`,
        'gu',
      ),
    ),
  ].map(([, name]) => name!);

  const loaders =
    variables.length === 0
      ? created
      : String.raw`${created}|(?<![\w$.])(?:${alternatives(variables)})`;

  return [
    // Nothing puts these files in the cloud, so any name counts.
    ...stringArguments(code, loaders),
    // Other functions can have such a name, so only the name of a built-in counts. A call of
    // `process.getBuiltinModule` does not count, because packages use it to ask what is there.
    ...stringArguments(code, 'require').filter((specifier) => isBuiltin(specifier)),
  ];
};

/**
 * Lists the members of `Bun` that code calls although the cloud does not have them. Code that first
 * looks whether a member exists has another way, so that member does not count.
 */
const findMissingBunMembers = ({ text, mask }: Code): string[] => {
  const used = [...mask.matchAll(/(?<![\w$.])(?:globalThis\.)?Bun\.([\w$]+)\s*[(.`]/gu)].map(
    ([, name]) => name!,
  );

  const imported = [...mask.matchAll(/\bimport\s*\{([^{}]*)\}\s*from\s*(["'])( {3})\2/dgu)].flatMap(
    ({ 1: names, indices }) =>
      text.slice(...indices![3]!) === 'bun'
        ? names!.split(',').map((name) => name.trim().split(/\s+/u))
        : [],
  );

  return [
    ...used.filter((name) => {
      const member = String.raw`\bBun\.${alternatives([name])}(?![\w$])`;

      return !new RegExp(
        String.raw`typeof\s+(?:globalThis\.)?${member}|${member}\s*(?:\?|&&|\|\||[!=]==?|\))`,
        'u',
      ).test(mask);
    }),
    ...imported.flatMap(([name = '']) => (name === '' || name === 'type' ? [] : [name])),
  ].filter((name) => !cloudBunMembers.has(name));
};

/** Lists what the cloud runtime lacks, whether or not Bun bundled the code. */
const findMissingFeatures = (code: Code): string[] => [
  ...findHiddenRequires(code).flatMap((specifier) => {
    if (isCloudBuiltin(specifier)) return [];

    return isBuiltin(specifier)
      ? [`imports ${specifier}, which the cloud runtime does not have`]
      : [`loads ${specifier} at run time, when its files are not there`];
  }),
  ...findMissingBunMembers(code).map(
    (name) => `uses Bun.${name}, which the cloud runtime does not have`,
  ),
];

/** The code before the module name in each kind of import, as Bun prints it. */
const importForms = new Map([
  ['import-statement', String.raw`\b(?:from|import)`],
  ['dynamic-import', String.raw`\bimport\s*\(`],
  ['require-call', String.raw`require[\w$]*\s*\(`],
  ['require-resolve', String.raw`require[\w$]*\.resolve\s*\(`],
]);

/**
 * Reports whether an import that Bun listed is still in the code. Bun also lists the imports that
 * tree shaking removed, and a missing optional package that it replaced with an error.
 */
const isLeft = ({ path, kind, external }: FileImport, code: Code): boolean => {
  const names = stringsAfter(code, importForms.get(kind) ?? [...importForms.values()].join('|'));

  // Bun writes the absolute path of a file that `require.resolve` found.
  return kind === 'require-resolve' && external !== true ? names.length > 0 : names.includes(path);
};

/** Explains why the cloud cannot run an import, or returns nothing when it can. */
const explainImport = ({ path: specifier, kind, external }: FileImport): string | undefined => {
  if (kind === 'require-resolve') return `uses require.resolve(), which has no files to find there`;

  if (external !== true) return undefined;

  if (kind === 'dynamic-import') {
    // Bun accepts a missing package only when the code handles its absence, as it does locally.
    if (!isBuiltin(specifier) && /^[@\w]/u.test(specifier) && !specifier.includes(':'))
      return undefined;

    return `uses import() for ${specifier}, which works only for modules that Bun can bundle`;
  }

  if (isCloudBuiltin(specifier)) return undefined;

  return isBuiltin(specifier) || specifier.startsWith('bun:')
    ? `imports ${specifier}, which the cloud runtime does not have`
    : `imports ${specifier}, which Bun does not bundle`;
};

/** Lists why the code of one bundled file cannot run in the cloud. */
const findUnsupportedInModule = (imports: readonly FileImport[], text: string): string[] => {
  const code = readCode(text);

  return [
    ...new Set([
      ...imports.flatMap((imported) =>
        isLeft(imported, code) ? (explainImport(imported) ?? []) : [],
      ),
      ...findMissingFeatures(code),
    ]),
  ];
};

/** Lists why a metric script that runs as it is written cannot run in the cloud. */
const findUnsupportedInScript = (source: string): string[] => [
  ...new Set([
    ...listStaticImports(source).flatMap(({ specifier, isTypeOnly }) =>
      isTypeOnly || isCloudBuiltin(specifier)
        ? []
        : [`imports ${specifier}, which the cloud runtime does not have`],
    ),
    ...findMissingFeatures(readCode(source)),
  ]),
];

export { cloudBuiltins, findUnsupportedInModule, findUnsupportedInScript };
