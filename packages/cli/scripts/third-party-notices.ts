import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import {
  ACCEPTED_LICENSES,
  PERMISSIVE_LICENSES,
  SUPPLIED_LICENSE_TEXTS,
} from './license-policy.js';
import { readPackageManifest } from './package-manifest.js';

type BundledPackage = {
  name: string;
  version: string;
  license: string;
  homepage: string | undefined;
  /**
   * License, notice and copying files shipped in the package root, in name order, or the text
   * the license policy supplies when the package ships none. `label` says where each came from.
   */
  texts: Array<{ label: string; text: string }>;
};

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

/**
 * Reads one bundled package's manifest and license files, and applies the license policy: the
 * license must be permissive or accepted by the owner, and its text must ship with the bundle.
 */
const readBundledPackage = async (root: string): Promise<BundledPackage> => {
  const { name, version, license, homepage } = await readPackageManifest(root);
  const id = `${name}@${version}`;

  if (license === undefined) {
    throw new Error(`Bundled package ${id} declares no license; it cannot be redistributed.`);
  }

  if (!isPermissive(license) && ACCEPTED_LICENSES.get(name) !== license) {
    throw new Error(
      `Bundled package ${id} is ${license}, which is not permissive. Remove it from the bundle, ` +
        'or record the owner decision in ACCEPTED_LICENSES in scripts/license-policy.ts.',
    );
  }

  const files = (await readdir(root)).filter((file) => LICENSE_FILE.test(file)).sort();

  const texts = await Promise.all(
    files.map(async (file) => ({
      label: file,
      text: (await readFile(join(root, file), 'utf8')).trim(),
    })),
  );

  if (texts.length > 0) return { name, version, license, homepage, texts };

  const supplied = SUPPLIED_LICENSE_TEXTS.get(id);

  if (supplied === undefined) {
    throw new Error(
      `Bundled package ${id} ships no license file. Add its license text to ` +
        'SUPPLIED_LICENSE_TEXTS in scripts/license-policy.ts.',
    );
  }

  return {
    name,
    version,
    license,
    homepage,
    texts: [{ label: `License text from ${supplied.source}`, text: supplied.text }],
  };
};

/**
 * Collects every third-party package whose code the bundle inlines, from absolute input paths.
 * Fails when a package's license is missing, not permissive and not accepted, or has no text to
 * ship, because its code would otherwise ship without permission or without its notice.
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

    const texts = entry.texts.map(({ label, text }) => `\n\n${label}:\n\n${text}`).join('');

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
