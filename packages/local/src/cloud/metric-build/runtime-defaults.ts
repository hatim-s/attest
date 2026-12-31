import { readModuleCode, splitByModule } from './portable-output.js';

/** The condition in Bun's `__toESM` helper. Bun 1.4.0 lacks the last part, and 1.4.1 added it. */
const defaultCondition =
  /\bisNodeMode \|\| !mod \|\| !mod\.__esModule(?: \|\| !__hasOwnProp\.call\(mod, "default"\))? \?/u;

const COMPLETE_CONDITION =
  'isNodeMode || !mod || !mod.__esModule || !__hasOwnProp.call(mod, "default") ?';

/** The names can have letters outside ASCII, because Bun takes them from the file name. */
const commonJsWrapper = /\bvar (require_[^\s=]+) = __commonJS\(/gu;

/** Finds a helper that another bundler put into a package. Bun does not always rename it. */
const ownHelper = /(?<![\w$.])__toESM\s*=(?!=)|\bfunction\s+__toESM\b/u;

/** Lists the files that Bun wrapped as CommonJS. */
const listCommonJsFiles = (code: string, keys: ReadonlySet<string>): string[] =>
  [...readModuleCode(code, keys)].flatMap(([key, part]) =>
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
 * calls, and skips a file that has a helper of the same name. Returns nothing when this version of Bun
 * writes them in another way.
 */
const withRuntimeDefaults = (
  code: string,
  keys: ReadonlySet<string>,
  filesInModulePackages: ReadonlySet<string>,
): string | undefined => {
  const { helpers, segments } = splitByModule(code, keys);

  if (!/^var __toESM = /mu.test(helpers)) return code;

  if (!defaultCondition.test(helpers)) return undefined;

  const wholeFiles = new Set<string>();
  const filesWithOwnHelper = new Set<string>();

  for (const [key, text] of readModuleCode(code, keys)) {
    if (ownHelper.test(text)) filesWithOwnHelper.add(key);

    if (filesInModulePackages.has(key))
      for (const [, name] of text.matchAll(commonJsWrapper)) wholeFiles.add(name!);
  }

  const edited = segments.map(({ key, text }) =>
    filesWithOwnHelper.has(key)
      ? { text, isKnown: true }
      : {
          text: text.replace(
            /(?<![\w$])__toESM\((require_[^\s()]+)\(\)(?:, 1)?\)/gu,
            (_call, name: string) => `__toESM(${name}()${wholeFiles.has(name) ? ', 1' : ''})`,
          ),
          isKnown: !/(?<![\w$])__toESM\(require_[^\s()]+\(\),(?! 1\))/u.test(text),
        },
  );

  if (edited.some(({ isKnown }) => !isKnown)) return undefined;

  return [
    helpers.replace(defaultCondition, COMPLETE_CONDITION),
    ...edited.map(({ text }) => text),
  ].join('');
};

export { listCommonJsFiles, withRuntimeDefaults };
