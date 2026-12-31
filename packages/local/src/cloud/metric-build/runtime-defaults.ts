import { splitByModule } from './portable-output.js';

/** The condition in Bun's `__toESM` helper. Bun 1.4.0 lacks the last part, and 1.4.1 added it. */
const defaultCondition =
  /\bisNodeMode \|\| !mod \|\| !mod\.__esModule(?: \|\| !__hasOwnProp\.call\(mod, "default"\))? \?/u;

const COMPLETE_CONDITION =
  'isNodeMode || !mod || !mod.__esModule || !__hasOwnProp.call(mod, "default") ?';

const commonJsWrapper = /\bvar (require_[\w$]+) = __commonJS\(/gu;

/** Lists the files that Bun wrapped as CommonJS. */
const listCommonJsFiles = (code: string, keys: ReadonlySet<string>): string[] =>
  [...splitByModule(code, keys).parts].flatMap(([key, part]) =>
    part.search(commonJsWrapper) === -1 ? [] : [key],
  );

/**
 * Gives `import x from` a CommonJS file the value that `bun file.ts` gives it. A compiled file marks
 * its exports with `__esModule`, and Bun's runtime then uses its `default`, unless the file is in a
 * package with `"type": "module"`. Bun's bundler has other rules, which changed between versions, and
 * no option for them, so a metric could score differently in the cloud.
 *
 * Bun calls `__toESM(require_file(), 1)` to use the whole file and leaves out the 1 to use its
 * `default`. This sets the 1 for each file by the runtime's rule. It changes only Bun's own helper and
 * calls: a package can contain a helper of the same name, which Bun then renames. Returns nothing when
 * this version of Bun writes them in another way.
 */
const withRuntimeDefaults = (
  code: string,
  keys: ReadonlySet<string>,
  filesInModulePackages: ReadonlySet<string>,
): string | undefined => {
  const { helpers, parts } = splitByModule(code, keys);

  if (!/^var __toESM = /mu.test(helpers)) return code;

  if (!defaultCondition.test(helpers)) return undefined;

  const wholeFiles = new Set(
    [...parts].flatMap(([key, part]) =>
      filesInModulePackages.has(key)
        ? [...part.matchAll(commonJsWrapper)].map(([, name]) => name!)
        : [],
    ),
  );

  const body = code
    .slice(helpers.length)
    .replace(
      /(?<![\w$])__toESM\((require_[\w$]+)\(\)(?:, 1)?\)/gu,
      (_call, name: string) => `__toESM(${name}()${wholeFiles.has(name) ? ', 1' : ''})`,
    );

  if (/(?<![\w$])__toESM\(require_[\w$]+\(\),(?! 1\))/u.test(body)) return undefined;

  return helpers.replace(defaultCondition, COMPLETE_CONDITION) + body;
};

export { listCommonJsFiles, withRuntimeDefaults };
