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
 * Static imports and re-exports. The first pattern reads one line loosely. The second follows the
 * syntax across lines, with a brace list that may hold comments. Hosts run these on uploaded text,
 * so each match attempt looks at a bounded or unambiguous stretch.
 */
const staticImports = [
  /\b(?:import|export)\s(?:[^;\n]{0,1000}?\sfrom\s*)?["']([^"'\n]+)["']/gu,
  /\b(?:import|export)\b\s*(?:type\s+)?(?:(?:[\w$]+(?:\s*,)?\s*)?(?:\*\s*(?:as\s+[\w$]+\s*)?|\{[^{}]*\}\s*)?from\s*)?["']([^"'\n]+)["']/gu,
];

/**
 * Reports whether a TypeScript metric uses more than the runtime built-ins, so it must be bundled
 * before it runs from a single file. Reads text rather than syntax: a match inside a comment or a
 * string costs a build that changes nothing.
 */
const needsMetricBuild = (source: string): boolean =>
  /\b(?:import|require)\s*\(/u.test(source) ||
  staticImports.some((pattern) =>
    [...source.matchAll(pattern)].some(([, specifier]) => !runtimeModule.test(specifier!)),
  );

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
    if (needsMetricBuild(source) || /\b(?:eval|Function)\s*\(/u.test(source)) reject();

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

export { needsMetricBuild, validatePortableMetricSource };
