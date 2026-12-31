import type { BundledModule } from './bundled-modules.js';

/** Matches the comment that Bun puts above the code of each file. */
const modulePathComment = /^\/\/ (.+)$/gmu;

type SplitBuild = {
  /** Bun's own helper functions, which come before the first comment. */
  helpers: string;
  /** The code of each file. Bun can split a file into several parts, which are joined here. */
  parts: Map<string, string>;
};

/** Splits a build into Bun's helpers and the code of each file, by the comment above each part. */
const splitByModule = (code: string, keys: ReadonlySet<string>): SplitBuild => {
  const parts = new Map<string, string>();

  const comments = [...code.matchAll(modulePathComment)].filter(([, key]) => keys.has(key!));

  for (const [index, { 0: comment, 1: key, index: start }] of comments.entries()) {
    const part = code.slice(start + comment.length, comments[index + 1]?.index);
    parts.set(key!, (parts.get(key!) ?? '') + part);
  }

  return { helpers: code.slice(0, comments[0]?.index), parts };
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

export { findFolderPath, splitByModule, withPortablePaths };
