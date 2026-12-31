import { maskLiterals } from './mask-literals.js';
import { EvalResolutionError } from './resolution-project.js';

const pythonModules = new Set([
  '__future__',
  'base64',
  'collections',
  'dataclasses',
  'datetime',
  'decimal',
  'enum',
  'functools',
  'hashlib',
  'heapq',
  'io',
  'itertools',
  'json',
  'math',
  'operator',
  'random',
  're',
  'statistics',
  'string',
  'sys',
  'time',
  'typing',
  'unicodedata',
]);

/** Modules that a TypeScript metric can import without a build. */
const runtimeModule = /^(?:node:[a-zA-Z0-9_/]+|bun)$/u;

/**
 * Reports whether a TypeScript source names only runtime built-ins, going by its text. Hosts apply
 * this to stored revisions, so a source that passes must keep passing. The bound on a line keeps the
 * check fast on text that was made to slow it down.
 */
const isSelfContained = (source: string): boolean =>
  !/\b(?:import|require)\s*\(/u.test(source) &&
  [
    ...source.matchAll(/\b(?:import|export)\s(?:[^;\n]{0,1000}?\sfrom\s*)?["']([^"'\n]+)["']/gu),
  ].every(([, specifier]) => runtimeModule.test(specifier!));

/** Matches static imports and re-exports in masked code, also when the list of names spans lines. */
const staticImport =
  /(?<![\w$.])(?:import|export)\b\s*(type\b\s*)?(?:(?:[\w$]+\s*(?:,\s*)?)?(?:\*\s*(?:as\b\s*[\w$]+\s*)?|\{([^{}]*)\}\s*)?from\b\s*)?(["'])( *)\3/dgu;

type StaticImport = {
  specifier: string;
  /** TypeScript removes the import, so it loads nothing. */
  isTypeOnly: boolean;
};

/** Lists the static imports and re-exports of a TypeScript source, without running or parsing it. */
const listStaticImports = (source: string): StaticImport[] =>
  [...maskLiterals(source).matchAll(staticImport)].map(({ 1: type, 2: names, indices }) => ({
    specifier: source.slice(...indices![4]!),
    isTypeOnly:
      type !== undefined ||
      (names !== undefined &&
        names.trim() !== '' &&
        names.split(',').every((name) => name.trim() === '' || /^\s*type\s+[\w$]/u.test(name))),
  }));

/**
 * Reports whether a TypeScript metric imports more than the runtime built-ins, so that it must be
 * bundled. This also finds imports that `isSelfContained` does not see, such as a list of names that
 * spans lines or a comment before a bracket.
 */
const needsMetricBuild = (source: string): boolean =>
  !isSelfContained(source) ||
  /(?<![\w$.])(?:import|require)\s*\(/u.test(maskLiterals(source)) ||
  listStaticImports(source).some(({ specifier }) => !runtimeModule.test(specifier));

/**
 * Checks a metric source that runs as it was written. Bundled TypeScript does not pass through here.
 * This is an early error for the author. Runtime isolation remains the security boundary.
 */
const validatePortableMetricSource = (path: string, source: string): void => {
  const isTypeScript = path.endsWith('.ts');

  const reject = (): never => {
    throw new EvalResolutionError(
      'project_invalid',
      `Metric source ${path} must be self-contained and use only supported runtime built-ins.`,
      {
        details: { file: path },
        hint: isTypeScript
          ? 'Remove eval and Function. If the metric imports a helper or a package, push it again with `tasdiq cloud push`, which bundles it.'
          : 'Inline project helpers. Python metrics can import only the supported standard library modules.',
      },
    );
  };

  if (isTypeScript) {
    if (!isSelfContained(source) || /\b(?:eval|Function)\s*\(/u.test(source)) reject();

    return;
  }

  if (/\b(?:__import__|exec|eval)\s*\(/u.test(source)) reject();

  for (const match of source.matchAll(
    /(?:^|[;\n])\s*(?:from\s+([^\s]+)\s+import\b|import\s+([^\n;]+))/gu,
  )) {
    const modules =
      match[1] === undefined
        ? match[2]!.split(',').map((entry) => entry.trim().split(/\s/u)[0]!)
        : [match[1]];

    if (modules.some((module) => !pythonModules.has(module.split('.')[0]!))) reject();
  }
};

export { listStaticImports, needsMetricBuild, validatePortableMetricSource };
