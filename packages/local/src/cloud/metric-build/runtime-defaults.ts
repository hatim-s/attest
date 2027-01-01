import { maskLiterals } from '@tasdiq/core';
import { freeName } from './masked-code.js';
import { readModuleCode, splitByModule } from './portable-output.js';

/** The condition in Bun's `__toESM` helper. Bun 1.4.0 lacks the last part, and 1.4.1 added it. */
const defaultCondition =
  /\bisNodeMode \|\| !mod \|\| !mod\.__esModule(?: \|\| !__hasOwnProp\.call\(mod, "default"\))? \?/u;

const COMPLETE_CONDITION =
  'isNodeMode || !mod || !mod.__esModule || !__hasOwnProp.call(mod, "default") ?';

/** The names can have letters outside ASCII, because Bun takes them from the file name. */
const commonJsWrapper = /\bvar (require_[^\s=]+) = __commonJS\(/gu;

/**
 * Finds a file that has a `__toESM` of its own, from esbuild or tsdown: it assigns, declares or takes
 * the name. In every other file the name can only be Bun's, because Bun renames what would clash at
 * the top level, and a CommonJS file is a closed function.
 */
const ownHelper = /(?<![\w$.])__toESM(?![\w$]|\s*\()|\bfunction\s+__toESM(?![\w$])/u;

const helperCall = String.raw`${freeName}__toESM\((require_[^\s()]+)\(\)`;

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
 * calls, because packages that esbuild or tsdown bundled call a helper of the same name. Returns
 * nothing when this version of Bun writes them in another way.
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
    if (ownHelper.test(maskLiterals(text))) filesWithOwnHelper.add(key);

    if (filesInModulePackages.has(key))
      for (const [, name] of text.matchAll(commonJsWrapper)) wholeFiles.add(name!);
  }

  const edited: string[] = [];

  for (const { key, text } of segments) {
    if (filesWithOwnHelper.has(key)) {
      edited.push(text);
      continue;
    }

    // A second argument that is not 1 means that this Bun has other modes than the ones known here.
    if (new RegExp(String.raw`${helperCall},(?! 1\))`, 'u').test(text)) return undefined;

    edited.push(
      text.replace(
        new RegExp(String.raw`${helperCall}(?:, 1)?\)`, 'gu'),
        (_call, name: string) => `__toESM(${name}()${wholeFiles.has(name) ? ', 1' : ''})`,
      ),
    );
  }

  return [helpers.replace(defaultCondition, COMPLETE_CONDITION), ...edited].join('');
};

export { listCommonJsFiles, withRuntimeDefaults };
