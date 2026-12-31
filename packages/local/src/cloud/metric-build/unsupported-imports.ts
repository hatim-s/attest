import { isBuiltin } from 'node:module';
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

const isCloudBuiltin = (specifier: string): boolean =>
  cloudBuiltins.has(specifier.replace(/^node:/u, ''));

const escapePattern = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');

const alternatives = (names: Iterable<string>): string => [...names].map(escapePattern).join('|');

/** Matches the arguments of a call that has only a string, whose text is the second group. */
const literalArgument = String.raw`\(\s*(["'\x60])([^"'\x60\n]+)\1\s*\)`;

/**
 * Returns what a file loads through a `require` that Bun does not follow, because the file makes it
 * with `createRequire` or passes Bun's own to a variable.
 */
const findHiddenRequires = (code: string): string[] => {
  const creators = new Set(['createRequire']);

  for (const [, alias] of code.matchAll(/\bcreateRequire\s+as\s+([\w$]+)/gu)) creators.add(alias!);

  const created = String.raw`(?<![\w$])(?:${alternatives(creators)})\([^()]*\)`;

  // The look-behind keeps the search linear on long words, such as data in a string.
  const variables = [
    ...code.matchAll(
      new RegExp(
        String.raw`(?<![\w$])([\w$]+)\s*=\s*(?:(?:[\w$]+\.)?${created}|__require|import\.meta\.require)\s*[;,\n]`,
        'gu',
      ),
    ),
  ].map(([, name]) => name!);

  const loaders =
    variables.length === 0
      ? created
      : String.raw`${created}|(?<![\w$.])(?:${alternatives(variables)})`;

  // Nothing puts these files in the build, so any name counts.
  const loaded = [...code.matchAll(new RegExp(`(?:${loaders})${literalArgument}`, 'gu'))].map(
    ([, , specifier]) => specifier!,
  );

  // Other functions can have such a name, so only the name of a built-in counts. A call of
  // `process.getBuiltinModule` does not count, because packages use it to ask what is there.
  const builtins = [...code.matchAll(new RegExp(`require${literalArgument}`, 'gu'))].flatMap(
    ([, , specifier]) => (isBuiltin(specifier!) ? [specifier!] : []),
  );

  return [...loaded, ...builtins];
};

type FileImport = BunMetafile['inputs'][string]['imports'][number];

/** The code that comes before the module name in each kind of import, as Bun prints it. */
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
const isLeft = ({ path, kind, external }: FileImport, code: string): boolean => {
  // Bun writes the file's absolute path here when it found the file.
  const name = kind === 'require-resolve' && external !== true ? '' : `${escapePattern(path)}\\1`;

  return new RegExp(
    `${importForms.get(kind) ?? String.raw`\b(?:from|import|require)[\s\w$]*\(?`}\\s*(["'\`])${name}`,
    'u',
  ).test(code);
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

/** Lists why the code of one file cannot run in the cloud, going by the modules it still loads. */
const findUnsupportedImports = (imports: readonly FileImport[], code: string): string[] => {
  const reasons = imports
    .filter((imported) => isLeft(imported, code))
    .flatMap((imported) => explainImport(imported) ?? []);

  for (const specifier of findHiddenRequires(code)) {
    if (isCloudBuiltin(specifier)) continue;

    reasons.push(
      isBuiltin(specifier)
        ? `imports ${specifier}, which the cloud runtime does not have`
        : `loads ${specifier} at run time, when its files are not there`,
    );
  }

  return [...new Set(reasons)];
};

export { cloudBuiltins, findUnsupportedImports };
