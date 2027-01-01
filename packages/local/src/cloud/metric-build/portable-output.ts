import type { BundledModule } from './bundled-modules.js';

/**
 * Matches the comment that Bun puts above the code of each file. The second form is only for a path that
 * is not ASCII, so the same line with another path is text of someone's file.
 */
const modulePathComment = /^(?:\/\/ (.+)|\/\* (.*[^\p{ASCII}].*) \*\/)$/gmu;

/** One stretch of a build that comes from one file, including the comment that names the file. */
type Segment = { key: string; text: string };

type SplitBuild = {
  /** Bun's own helper functions, which come before the first comment. */
  helpers: string;
  /** The rest in order. Bun can split a file into several segments. */
  segments: Segment[];
};

/** Splits a build into Bun's helpers and the code of each file, by the comment above each part. */
const splitByModule = (code: string, keys: ReadonlySet<string>): SplitBuild => {
  const comments = [...code.matchAll(modulePathComment)].flatMap(({ index, 1: line, 2: block }) => {
    const key = (line ?? block)!;

    return keys.has(key) ? [{ index, key }] : [];
  });

  return {
    helpers: code.slice(0, comments[0]?.index),
    segments: comments.map(({ key, index }, position) => ({
      key,
      text: code.slice(index, comments[position + 1]?.index),
    })),
  };
};

/** Joins the code of each file, without the comments that name it. */
const readModuleCode = (code: string, keys: ReadonlySet<string>): Map<string, string> => {
  const modules = new Map<string, string>();

  for (const { key, text } of splitByModule(code, keys).segments)
    modules.set(key, (modules.get(key) ?? '') + text.slice(text.indexOf('\n')));

  return modules;
};

/**
 * Rewrites the comment above each file to the path that is the same on every machine. Bun's own path
 * depends on the package manager, and can hold the name of the user's home folder.
 */
const withPortablePaths = (code: string, modules: ReadonlyMap<string, BundledModule>): string =>
  code.replace(modulePathComment, (comment, line?: string, block?: string) => {
    const key = (line ?? block)!;
    const path = modules.get(key)?.path;

    return path === undefined || path === key ? comment : `// ${path}`;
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

export { findFolderPath, readModuleCode, splitByModule, withPortablePaths };
