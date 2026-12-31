import type { BundledModule } from './bundled-modules.js';

/** Matches the comment that Bun puts above the code of each file. */
const modulePathComment = /^\/\/ (.+)$/gmu;

/**
 * Splits a build into the code of each file, by the comments that Bun puts above it. A file can have
 * several parts. Bun's own helper functions come before the first comment and are left out.
 */
const splitByModule = (code: string, keys: ReadonlySet<string>): Map<string, string> => {
  const parts = new Map<string, string>();

  const comments = [...code.matchAll(modulePathComment)].filter(([, key]) => keys.has(key!));

  for (const [index, { 0: comment, 1: key, index: start }] of comments.entries()) {
    const part = code.slice(start + comment.length, comments[index + 1]?.index);
    parts.set(key!, (parts.get(key!) ?? '') + part);
  }

  return parts;
};

/**
 * Rewrites the comment above each file to the path that is the same on every machine. Bun's own path
 * depends on the package manager, and can hold the name of the user's home folder.
 */
const withPortablePaths = (code: string, modules: ReadonlyMap<string, BundledModule>): string =>
  code.replace(modulePathComment, (comment, key: string) => {
    const path = modules.get(key)?.path;

    return path === undefined ? comment : `// ${path}`;
  });

/**
 * The part of Bun's `__toESM` helper that picks the default import of a CommonJS package. Bun 1.4.1
 * added the last condition.
 */
const bundledDefault =
  /\bisNodeMode \|\| !mod \|\| !mod\.__esModule(?: \|\| !__hasOwnProp\.call\(mod, "default"\))? \?/u;

const RUNTIME_DEFAULT = '!mod || !mod.__esModule || !("default" in mod) ?';

/**
 * Gives `import x from` a CommonJS package the value that `bun file.ts` gives it. A compiled package
 * marks its exports with `__esModule`, and Bun then uses its `default`. Bun's bundler always takes
 * the whole module instead and has no option for it, so a metric could score differently in the
 * cloud. Returns nothing when this version of Bun writes the helper in another way.
 */
const withRuntimeDefaults = (code: string): string | undefined => {
  if (bundledDefault.test(code)) return code.replace(bundledDefault, RUNTIME_DEFAULT);

  return /\b__toESM\(/u.test(code) ? undefined : code;
};

/** Returns the first of these folders whose absolute path is in the code. */
const findFolderPath = (code: string, folders: Iterable<string>): string | undefined => {
  for (const folder of folders) {
    // The root folder is part of every path, so finding it says nothing.
    if (!/[^/]/u.test(folder)) continue;

    for (let at = code.indexOf(folder); at !== -1; at = code.indexOf(folder, at + 1)) {
      const before = code[at - 1] ?? '';
      const after = code[at + folder.length] ?? '';

      // `https://example.com/app` and `/application` do not name the folder `/app`. A lone `/app`
      // can be any route, so a folder at the top needs something below it.
      if (/[\w./-]/u.test(before) || /[\w-]/u.test(after)) continue;

      if (after === '/' || folder.lastIndexOf('/') > 0) return folder;
    }
  }

  return undefined;
};

export { findFolderPath, splitByModule, withPortablePaths, withRuntimeDefaults };
