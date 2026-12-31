import type { BunBuild } from './bun-build.js';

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

type UnsupportedImport = {
  /** The key of the input that has the import. */
  importer: string;
  specifier: string;
  /** Set when only the way of importing is unsupported, not the module. */
  form?: 'import()' | 'require.resolve()';
};

const isCloudBuiltin = (specifier: string): boolean =>
  cloudBuiltins.has(specifier.replace(/^node:/u, ''));

const escapePattern = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');

/**
 * Finds the names that hold a `require` made by `createRequire`, and returns what the code asks them
 * for. Bun resolves an ordinary `require`, but it does not follow one that a package makes itself.
 */
const createdRequireSpecifiers = (code: string): string[] => {
  const names = [...code.matchAll(/([\w$]+)\s*=\s*createRequire\d*\(/gu)].map(([, name]) =>
    escapePattern(name!),
  );

  if (names.length === 0) return [];

  return [
    ...code.matchAll(
      new RegExp(`(?<![\\w$.])(?:${names.join('|')})\\(\\s*(["'])([^"'\\n]+)\\1`, 'gu'),
    ),
  ].map(([, , specifier]) => specifier!);
};

/**
 * Lists the imports that are left in a build and that the cloud runtime cannot load. Bun lists what
 * every input imports, also when tree shaking removed the import, so each one must still be in the
 * code to count.
 */
const findUnsupportedImports = ({ code, inputs, bytesInOutput }: BunBuild): UnsupportedImport[] => {
  const unsupported: UnsupportedImport[] = [];

  for (const [importer, { imports }] of Object.entries(inputs)) {
    if ((bytesInOutput.get(importer) ?? 0) === 0) continue;

    for (const { path: specifier, kind, external } of imports) {
      if (external !== true) continue;

      const form =
        kind === 'dynamic-import'
          ? 'import()'
          : kind === 'require-resolve'
            ? 'require.resolve()'
            : undefined;

      const isLeft = new RegExp(
        `(?:\\bfrom|\\bimport|\\bimport\\s*\\(|require[\\w$]*(?:\\.resolve)?\\s*\\()\\s*(["'\`])${escapePattern(specifier)}\\1`,
        'u',
      );

      if ((form !== undefined || !isCloudBuiltin(specifier)) && isLeft.test(code))
        unsupported.push({
          importer,
          specifier,
          form: isCloudBuiltin(specifier) ? form : undefined,
        });

      if (/^(?:node:)?module$/u.test(specifier))
        unsupported.push(
          ...createdRequireSpecifiers(code)
            .filter((required) => !isCloudBuiltin(required))
            .map((required) => ({ importer, specifier: required })),
        );
    }
  }

  return unsupported;
};

export { cloudBuiltins, findUnsupportedImports };
