import { isBuiltin } from 'node:module';
import { listStaticImports } from '@tasdiq/core';
import type { BunMetafile } from './bun-build.js';
import { findMissingBunMembers } from './bun-members.js';
import {
  alternatives,
  isInTry,
  maskCode,
  stringArguments,
  stringsAfter,
  type FoundString,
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

/**
 * Lists what code loads through a `require` that Bun does not follow, because the code makes it with
 * `createRequire`, or passes Bun's own to a variable or a function.
 *
 * An installed package that asks for another package in a `try` block is made to work without it. A
 * file is different, because it is there locally. So is code of the user's own, which would silently
 * take its fallback in the cloud.
 */
const findHiddenRequires = (code: MaskedCode, isInstalled: boolean): string[] => {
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

  // A UMD package hands Bun's `require` to its factory, which then asks for files of the package. A
  // `require` that nothing handed over belongs to the package, as in a browserify bundle.
  const isHandedOver = /[(,]\s*__require\s*[,)]/u.test(mask);

  const isOptional = ({ index, value }: FoundString): boolean =>
    isInstalled && !isBuiltin(value) && !/^[./]/u.test(value) && isInTry(code, index);

  return [
    // Nothing puts these files in the cloud, so any name counts.
    ...stringArguments(code, loaders).filter((found) => !isOptional(found)),
    // A call of `process.getBuiltinModule` does not count, because packages use it to ask what is there.
    ...stringArguments(code, String.raw`(?:__|import\.meta\.)require`).filter(({ value }) =>
      isBuiltin(value),
    ),
    ...(isHandedOver ? stringArguments(code, String.raw`(?<![\w$.])require\d*`) : []).filter(
      ({ value }) => isBuiltin(value) || /^\.{1,2}\//u.test(value),
    ),
  ].map(({ value }) => value);
};

/** Lists what the cloud runtime lacks, whether or not Bun bundled the code. */
const findMissingFeatures = (code: MaskedCode, isInstalled: boolean): string[] => [
  ...findHiddenRequires(code, isInstalled).flatMap((specifier) => {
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

type ModuleCode = {
  imports: readonly FileImport[];
  text: string;
  /** The code comes from an installed package, not from the project or a linked source folder. */
  isInstalled: boolean;
};

/** Lists why the code of one bundled file cannot run in the cloud. */
const findUnsupportedInModule = ({ imports, text, isInstalled }: ModuleCode): string[] => {
  const code = maskCode(text);

  return [
    ...new Set([
      ...imports.flatMap((imported) =>
        isLeft(imported, code) ? (explainImport(imported) ?? []) : [],
      ),
      ...findMissingFeatures(code, isInstalled),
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
    ...findMissingFeatures(maskCode(source), false),
  ]),
];

export { cloudBuiltins, findUnsupportedInModule, findUnsupportedInScript };
