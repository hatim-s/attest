import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { readPackageManifest } from './package-manifest.js';

type BundledPackage = {
  name: string;
  version: string;
  license: string;
  permissive: boolean;
  homepage: string | undefined;
  /** License, notice and copying files shipped in the package root, in name order. */
  texts: Array<{ file: string; text: string }>;
};

/** SPDX identifiers that allow redistribution in a bundle with only attribution. */
const PERMISSIVE_LICENSES = new Set([
  '0BSD',
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MIT-0',
  'Unlicense',
]);

const LICENSE_FILE = /^(?:licen[cs]e|copying|notice)(?:[.-].*)?$/iu;

/**
 * Finds the package that owns a bundled file. The last `node_modules` segment names it, so a
 * nested copy is attributed to itself rather than to the package that depends on it.
 */
const owningPackageRoot = (file: string): string | undefined => {
  const marker = '/node_modules/';
  const index = file.lastIndexOf(marker);

  if (index === -1) return undefined;
  const rest = file.slice(index + marker.length).split('/');
  const nameLength = rest[0]?.startsWith('@') ? 2 : 1;

  return file.slice(0, index + marker.length) + rest.slice(0, nameLength).join('/');
};

/**
 * An expression is permissive when every identifier is, or, for an `OR` choice without `AND`,
 * when any alternative is: the bundle can then be distributed under that alternative.
 */
const isPermissive = (expression: string): boolean => {
  const identifiers = expression
    .replaceAll(/[()]/gu, ' ')
    .split(/\s+/u)
    .filter((token) => token !== '' && !['AND', 'OR', 'WITH'].includes(token));

  const permitted = identifiers.map((identifier) => PERMISSIVE_LICENSES.has(identifier));

  return /\bAND\b/u.test(expression) || !/\bOR\b/u.test(expression)
    ? permitted.every(Boolean)
    : permitted.some(Boolean);
};

/** Reads one bundled package's manifest and license files. */
const readBundledPackage = async (root: string): Promise<BundledPackage> => {
  const { name, version, license, homepage } = await readPackageManifest(root);

  if (license === undefined) {
    throw new Error(`Bundled package ${name} declares no license; it cannot be redistributed.`);
  }

  const files = (await readdir(root)).filter((file) => LICENSE_FILE.test(file)).sort();

  const texts = await Promise.all(
    files.map(async (file) => ({ file, text: (await readFile(join(root, file), 'utf8')).trim() })),
  );

  return { name, version, license, permissive: isPermissive(license), homepage, texts };
};

/**
 * Collects every third-party package whose code the bundle inlines, from absolute input paths.
 * Fails when a package declares no license, because its code would ship without permission.
 */
const collectBundledPackages = async (inputs: readonly string[]): Promise<BundledPackage[]> => {
  const roots = new Set(inputs.flatMap((input) => owningPackageRoot(input) ?? []));
  const packages = await Promise.all([...roots].map(readBundledPackage));

  // One entry per name and version: isolated installs can hold the same package at two paths.
  const unique = new Map(packages.map((entry) => [`${entry.name}@${entry.version}`, entry]));

  return [...unique.values()].sort((left, right) => left.name.localeCompare(right.name));
};

/** Renders the notices file shipped beside the bundle. */
const renderNotices = (packages: readonly BundledPackage[]): string => {
  const sections = packages.map((entry) => {
    const heading = `## ${entry.name}@${entry.version}\n\nLicense: ${entry.license}`;
    const homepage = entry.homepage === undefined ? '' : `\nHomepage: ${entry.homepage}`;

    const texts =
      entry.texts.length === 0
        ? '\n\nThe package ships no license file; its manifest declares the license above.'
        : entry.texts.map(({ file, text }) => `\n\n${file}:\n\n${text}`).join('');

    return `${heading}${homepage}${texts}`;
  });

  return [
    '# Third-party notices',
    '',
    'The `attest` command in `dist/cli.js` and its `dist/cli-*.js` chunks include code from the',
    'packages below. Each keeps its own license, reproduced here.',
    '',
    sections.join('\n\n---\n\n'),
    '',
  ].join('\n');
};

export { collectBundledPackages, renderNotices, type BundledPackage };
