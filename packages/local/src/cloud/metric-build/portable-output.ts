import type { BundledModule } from './bundled-modules.js';

/**
 * Rewrites the comment that Bun puts above each file to the path that is the same on every machine.
 * Bun's own path depends on the package manager, and can hold the name of the user's home folder.
 */
const withPortablePaths = (code: string, modules: ReadonlyMap<string, BundledModule>): string =>
  code.replace(/^(\s*\/\/ )(.+)$/gmu, (comment, start: string, key: string) => {
    const path = modules.get(key)?.path;

    return path === undefined ? comment : `${start}${path}`;
  });

/** Returns the first of these folders whose absolute path is in the code. */
const findFolderPath = (code: string, folders: readonly string[]): string | undefined =>
  folders.find((folder) => {
    // The root folder is part of every path, so finding it says nothing.
    if (!/[^/]/u.test(folder)) return false;

    for (let at = code.indexOf(folder); at !== -1; at = code.indexOf(folder, at + 1)) {
      const before = code[at - 1] ?? '';
      const after = code[at + folder.length] ?? '';

      // `https://example.com/app` and `/application` do not name the folder `/app`. A lone `/app`
      // can be any route, so a folder at the top needs something below it.
      if (/[\w./-]/u.test(before) || /[\w-]/u.test(after)) continue;

      if (after === '/' || folder.lastIndexOf('/') > 0) return true;
    }

    return false;
  });

export { findFolderPath, withPortablePaths };
