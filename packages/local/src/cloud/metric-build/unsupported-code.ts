import { isBuiltin } from 'node:module';
import { listStaticImports } from '@tasdiq/core';
import type { BunMetafile } from './bun-build.js';
import { findMissingBunMembers } from './bun-members.js';
import {
  alternatives,
  freeName,
  maskCode,
  stringArguments,
  stringsAfter,
  type MaskedCode,
} from './masked-code.js';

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

type FileImport = BunMetafile['inputs'][string]['imports'][number];

const isCloudBuiltin = (specifier: string): boolean =>
  cloudBuiltins.has(specifier.replace(/^node:/u, ''));

/** Stands for a name that the code puts together at run time. */
const COMPUTED_NAME = 'a name that it computes';

/**
 * Lists what JavaScript loads through a `require` that Bun does not follow, because the code makes it with
 * `createRequire`, or passes Bun's own to a variable or a function.
 *
 * A load in a `try` block counts too. What it asks for can be there on this machine, and then only the
 * cloud would take the fallback, without a sign that the score is another one.
 */
const findHiddenRequires = (code: MaskedCode, isInstalled: boolean): string[] => {
  const { mask } = code;
  const creators = new Set(['createRequire']);

  for (const [, alias] of mask.matchAll(/\bcreateRequire\s+as\s+([\w$]+)/gu)) creators.add(alias!);

  const created = String.raw`(?<![\w$])(?:${alternatives(creators)})\s*\([^()]*\)`;

  /** Lists the variables that a pattern is assigned to. The look-behind keeps long words fast. */
  const assigned = (value: string): string[] =>
    [
      ...mask.matchAll(
        new RegExp(String.raw`(?<![\w$])([\w$]+)\s*=\s*(?:${value})\s*(?:[;,\n]|$)`, 'gu'),
      ),
    ].map(([, name]) => name!);

  const callees = (names: readonly string[]): string[] =>
    names.length === 0 ? [] : [String.raw`${freeName}(?:${alternatives(names)})`];

  const makers = assigned(String.raw`(?:[\w$]+\.)?${created}`);
  const made = [created, ...callees(makers)].join('|');
  const renamed = callees(assigned(String.raw`(?:__|import\.meta\.)?require`));
  const loaded = stringArguments(code, [made, ...renamed].join('|'));

  // Code from a package is often made to work without what it asks for by a computed name. In a file
  // of the user's own, that would only hide the difference. A minifier uses one short name for many
  // things, so only longer names count.
  const named = [created, ...callees(makers.filter((name) => name.length > 2))].join('|');

  const calls = isInstalled
    ? []
    : [...mask.matchAll(new RegExp(String.raw`(?:${named})\s*\(`, 'gu'))];

  const computed = calls.length > stringArguments(code, named).length ? [COMPUTED_NAME] : [];

  // A UMD package hands Bun's `require` to its factory, which then asks for files of the package. A
  // `require` that nothing handed over belongs to the package, as in a browserify bundle.
  const isHandedOver = /[(,]\s*__require\s*[,)]/u.test(mask);

  return [
    // Nothing puts these files in the cloud, so any name counts.
    ...loaded,
    // A call of `process.getBuiltinModule` does not count, because packages use it to ask what is there.
    // Bun adds a number to the `__require` that esbuild put into a package.
    ...stringArguments(code, String.raw`${freeName}(?:__require\d*|import\.meta\.require)`).filter(
      ({ value }) => isBuiltin(value),
    ),
    ...(isHandedOver ? stringArguments(code, String.raw`${freeName}require\d*`) : []).filter(
      ({ value }) => isBuiltin(value) || /^\.{1,2}\//u.test(value),
    ),
  ]
    .map(({ value }) => value)
    .concat(computed);
};

/**
 * Ways to load something that Bun does not follow. Bun writes its own `require` as `__require`, so a key,
 * a field or a variable that is called `require` does not match.
 */
const freeRequires: readonly (readonly [RegExp, string])[] = [
  [/\bcreateRequire\b/u, 'createRequire()'],
  [/\bimport\.meta\.require\b/u, 'import.meta.require()'],
  [
    new RegExp(
      String.raw`(?<!typeof\s+)${freeName}__require(?![\w$]|\s*\(|\.(?:main|module|resolve)\b)`,
      'u',
    ),
    'require as a value',
  ],
];

/**
 * Lists the ways to load something that Bun does not follow in TypeScript, which people write and can
 * change. What they load can be there on this machine and is not there in the cloud, and a `try` block
 * would hide that. There are too many ways to write such a load to check what each one asks for.
 */
const findFreeRequires = ({ mask }: MaskedCode): string[] =>
  freeRequires.flatMap(([pattern, name]) =>
    pattern.test(mask)
      ? [`uses ${name}, and Bun cannot follow what that loads. Use import instead`]
      : [],
  );

/** Where a file comes from, which decides how strictly its loads are checked. */
type CodeOrigin = 'typescript' | 'javascript' | 'installed';

/**
 * Lists the built-ins that code of the user asks for through anything whose name ends in `require`, such
 * as `tools.require('zlib')`. In a file that runs text as code, the text counts too.
 */
const findNamedBuiltins = (code: MaskedCode): string[] => {
  const inText = /\b(?:eval|Function)\s*\(/u.test(code.mask)
    ? [...code.text.matchAll(/require\(\s*(["'`])([^"'`\n]+)\1\s*\)/gu)].map(([, , name]) => name!)
    : [];

  return [...stringArguments(code, 'require').map(({ value }) => value), ...inText].filter((name) =>
    isBuiltin(name),
  );
};

/** Lists what the cloud runtime lacks, whether or not Bun bundled the code. */
const findMissingFeatures = (code: MaskedCode, origin: CodeOrigin): string[] => [
  ...[
    ...(origin === 'typescript' ? [] : findHiddenRequires(code, origin === 'installed')),
    ...(origin === 'installed' ? [] : findNamedBuiltins(code)),
  ].flatMap((specifier) => {
    if (isCloudBuiltin(specifier)) return [];

    return isBuiltin(specifier)
      ? [`imports ${specifier}, which the cloud runtime does not have`]
      : [`loads ${specifier} at run time, when its files are not there`];
  }),
  ...(origin === 'typescript' ? findFreeRequires(code) : []),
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
const isLeft = ({ path, kind, external }: FileImport, code: MaskedCode): boolean => {
  const names = stringsAfter(
    code,
    importForms.get(kind) ?? [...importForms.values()].join('|'),
  ).map(({ value }) => value);

  // Bun writes the absolute path of a file that `require.resolve` found.
  return kind === 'require-resolve' && external !== true ? names.length > 0 : names.includes(path);
};

/** Explains why the cloud cannot run an import, or returns nothing when it can. */
const explainImport = ({ path: specifier, kind, external }: FileImport): string | undefined => {
  if (kind === 'require-resolve') return `uses require.resolve(), which has no files to find there`;

  if (external !== true) return undefined;

  if (kind === 'dynamic-import') {
    // Bun accepts a missing package only when the code handles its absence, as it does locally.
    const isPackage = /^[@\w]/u.test(specifier) && !specifier.includes(':');

    if (isPackage && !isBuiltin(specifier) && !isCloudBuiltin(specifier)) return undefined;

    return `uses import() for ${specifier}, which works only for modules that Bun can bundle`;
  }

  if (isCloudBuiltin(specifier)) return undefined;

  return isBuiltin(specifier) || specifier.startsWith('bun:')
    ? `imports ${specifier}, which the cloud runtime does not have`
    : `imports ${specifier}, which Bun does not bundle`;
};

/** Lists why the code of one bundled file cannot run in the cloud. */
const findUnsupportedInModule = (
  imports: readonly FileImport[],
  text: string,
  origin: CodeOrigin,
): string[] => {
  const code = maskCode(text);

  return [
    ...new Set([
      ...imports.flatMap((imported) =>
        isLeft(imported, code) ? (explainImport(imported) ?? []) : [],
      ),
      ...findMissingFeatures(code, origin),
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
    ...findMissingFeatures(maskCode(source), 'typescript'),
  ]),
];

export { cloudBuiltins, findUnsupportedInModule, findUnsupportedInScript };
